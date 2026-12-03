"""Batch updates read locked records after inverse changes."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from unittest.mock import patch

import pytest

from mp_crm.core.access.record_scope import RecordScope
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_relations_postgres import create_test_record

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_batch_reads_current_locked_row_once_after_inverse_version_bump() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        key = "BatchNode"
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [
                    parse_definition(
                        {
                            "formatVersion": 2,
                            "key": key,
                            "titleField": "name",
                            "fields": {
                                "name": {"type": "short_text"},
                                "parent": {"type": "relation"},
                                "children": {"type": "relation_many"},
                            },
                            "relations": {
                                "parent": {
                                    "kind": "many_to_one",
                                    "sourceField": "parent",
                                    "target": key,
                                    "targetField": "children",
                                }
                            },
                        }
                    )
                ],
            )
        left, right = sorted(
            [await create_test_record(client, case, key) for _ in range(2)],
            key=lambda row: row["id"],
        )
        root = f"/api/records/{key}"
        response = await client.patch(
            f"{root}/{left['id']}",
            headers=case.admin_headers,
            json={
                "expectedVersion": left["version"],
                "modelRevision": left["modelRevision"],
                "values": {"parent": right["id"]},
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        snapshots = [
            (await client.get(f"{root}/{row['id']}", headers=case.admin_headers)).json()
            for row in (left, right)
        ]
        with patch.object(
            RecordScope, "require", autospec=True, side_effect=RecordScope.require
        ) as reads:
            response = await client.post(
                f"{root}/update-many",
                headers=case.admin_headers,
                json={
                    "records": [
                        {"id": row["id"], "expectedVersion": row["version"]}
                        for row in snapshots
                    ],
                    "modelRevision": left["modelRevision"],
                    "values": {"parent": None, "name": "Batch"},
                },
            )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json() == {"updated": len(snapshots)}
        # The relation adapter separately rechecks update/relate permissions.
        # The initial per-row fetch itself must already be the locked one.
        for row in snapshots:
            first = next(
                call
                for call in reads.call_args_list
                if str(call.args[2]) == row["id"] and call.args[3] == "update"
            )
            assert first.kwargs.get("lock") is True
        for index, row in enumerate(snapshots):
            after = (
                await client.get(f"{root}/{row['id']}", headers=case.admin_headers)
            ).json()
            assert after["values"]["name"] == "Batch"
            assert after["version"] == row["version"] + 1 + index

    run_http_scenario(scenario)
