"""Actual table transport must not hold unrelated business tables hostage."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING
from unittest.mock import patch

import pytest

from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_prepared_auth_lifecycle_postgres import prepared_client

if TYPE_CHECKING:
    import httpx

    from mp_crm.records.models import RecordResult
    from mp_crm.records.projection import RecordProjection
    from mp_crm.records.query import RecordQueryPlan
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("prepared", [False, True])
def test_table_read_does_not_block_independent_write(*, prepared: bool) -> None:
    async def prepare(harness: IdentityHarness) -> None:
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text", "required": True}},
                }
                for key in ("ScopedTable", "IndependentTable")
            ],
        )

    async def exercise(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        if not prepared:
            await prepare(harness)
        writer = await harness.container.get(RecordWriter)
        await writer.create("ScopedTable", {"name": "Read"})
        csrf, _ = await login_client(client)
        entered, release = asyncio.Event(), asyncio.Event()
        original = RecordReader.page

        async def held_page(
            reader: RecordReader,
            query: RecordQueryPlan,
            limit: int,
            offset: int,
            projection: RecordProjection,
        ) -> tuple[tuple[RecordResult, ...], int]:
            result = await original(reader, query, limit, offset, projection)
            if query.definition.key == "ScopedTable":
                entered.set()
                await release.wait()
            return result

        with patch.object(RecordReader, "page", held_page):
            request = asyncio.create_task(
                client.post(
                    "/api/views/ScopedTable/table/query",
                    headers={"X-CSRF-Token": csrf},
                    json={},
                )
            )
            try:
                await asyncio.wait_for(entered.wait(), timeout=5)
                async with asyncio.timeout(2):
                    row = await writer.create("IndependentTable", {"name": "Write"})
                assert row.values["name"] == "Write"
            finally:
                release.set()
                response = await request
            assert response.status_code == HTTPStatus.OK, response.text

    async def prepared_scenario(harness: IdentityHarness) -> None:
        await prepare(harness)
        async with prepared_client(harness) as client:
            await exercise(client, harness)

    if prepared:
        run_identity_scenario(prepared_scenario)
    else:
        run_http_scenario(exercise)
