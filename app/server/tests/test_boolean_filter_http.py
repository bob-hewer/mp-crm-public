"""Boolean inequality must compile and execute through query and count."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_boolean_inequality_query_and_count() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": "BooleanFilter",
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text"},
                        "active": {"type": "boolean"},
                        "number": {"type": "integer"},
                    },
                }
            ],
        )
        writer = await harness.container.get(RecordWriter)
        enabled = await writer.create(
            "BooleanFilter", {"name": "Enabled", "active": True, "number": 1}
        )
        disabled = await writer.create(
            "BooleanFilter", {"name": "Disabled", "active": False, "number": 2}
        )
        for field, op, value, expected in (
            ("active", "ne", True, disabled.id),
            ("active", "ne", False, enabled.id),
            ("active", "eq", True, enabled.id),
            ("active", "eq", False, disabled.id),
            ("number", "ne", 1, disabled.id),
            ("number", "lt", 2, enabled.id),
        ):
            body = {"filters": [{"field": field, "op": op, "value": value}]}
            response = await client.post(
                "/api/records/BooleanFilter/query",
                headers=case.admin_headers,
                json=body,
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert [row["id"] for row in response.json()["items"]] == [str(expected)]
            counted = await client.post(
                "/api/records/BooleanFilter/count",
                headers=case.admin_headers,
                json=body,
            )
            assert counted.status_code == HTTPStatus.OK, counted.text
            assert counted.json()["count"] == 1

    run_http_scenario(scenario)
