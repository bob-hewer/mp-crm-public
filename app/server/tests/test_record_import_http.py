"""Verify record import and schema activation share a PostgreSQL transaction."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import text

from mp_crm.core.access.models import Permission
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.orm.calculations.locking import CALCULATION_LOCK, lock_calculations
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.replay_support import replay_key
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_relations_postgres import create_test_record

if TYPE_CHECKING:
    from collections.abc import Mapping
    from pathlib import Path

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def _concurrent_import(
    client: httpx.AsyncClient,
    harness: IdentityHarness,
    url: str,
    payload: Mapping[str, object],
    headers: Mapping[str, str],
) -> tuple[httpx.Response, httpx.Response]:
    tasks: list[asyncio.Task[httpx.Response]] = []
    try:
        async with harness.database.engine.begin() as blocker:
            await lock_calculations(blocker)

            tasks = [
                asyncio.create_task(client.post(url, json=payload, headers=headers))
                for _ in range(2)
            ]

            # Observe the actual lock wait, not merely task creation.
            async with asyncio.timeout(10):
                while True:
                    waiting = await blocker.scalar(
                        text(
                            "SELECT count(*) FROM pg_locks "
                            "WHERE locktype = 'advisory' AND NOT granted "
                            "AND database = (SELECT oid FROM pg_database "
                            "WHERE datname = current_database()) "
                            "AND classid = CAST(:high AS oid) "
                            "AND objid = CAST(:low AS oid) "
                            "AND objsubid = 1 AND mode = 'ExclusiveLock'"
                        ),
                        {
                            "high": CALCULATION_LOCK >> 32,
                            "low": CALCULATION_LOCK & 0xFFFFFFFF,
                        },
                    )
                    if waiting == len(tasks):
                        break
                    assert not any(task.done() for task in tasks)
                    await asyncio.sleep(0.025)

            # Both requests must survive the old five-second deadline.
            finished, _ = await asyncio.wait(tasks, timeout=5.5)
            assert not finished

        first, retry = await asyncio.gather(*tasks)
        return first, retry
    finally:
        await asyncio.gather(*tasks, return_exceptions=True)


def test_import_rolls_back_records_and_metadata_then_retries(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        harness.settings.time_zone = "Europe/Moscow"
        case = await setup_access_scenario(client, harness)
        url = f"/api/records/{BUSINESS}"
        date = "16.09.2026 13:36:55"
        changed = "2026-09-16T13:36:55"
        request = {
            "modelRevision": case.model_revision,
            "titleLocale": "en",
            "headers": ["Title", "Comment", "Created", "Updated", "Local date"],
            "mapping": [
                {"column": 0, "field": "name"},
                {
                    "column": 1,
                    "field": "sourceNote",
                    "newField": {"type": "long_text", "label": "Примечание"},
                },
                {"column": 2, "field": "createdAt"},
                {"column": 3, "field": "updatedAt"},
                {
                    "column": 4,
                    "field": "sourceDate",
                    "newField": {"type": "date", "label": "Дата"},
                },
            ],
            "rows": [
                ["First", "note", date, changed, "16.09.2026"],
                ["x" * 1000, "bad", date, changed, "16.09.2026"],
            ],
        }
        denied = await client.post(
            url + "/import", json=request, headers=case.member_headers
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        failed = await client.post(
            url + "/import", json=request, headers=case.admin_headers
        )
        assert failed.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, failed.text
        assert "Строка 3" in failed.text, failed.text
        assert failed.json()["error"]["details"]["validationMessage"]["row"] == (
            len(request["rows"]) + 1
        )
        assert (
            await client.post(url + "/query", headers=case.admin_headers, json={})
        ).json()["items"] == []
        descriptor = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        assert descriptor["modelRevision"] == case.model_revision
        assert "sourceNote" not in str(descriptor["fields"])
        request["rows"] = [["First", "note", date, changed, "16.09.2026"]]
        replay_headers = case.admin_headers | {"Idempotency-Key": replay_key("import")}
        first, retry = await _concurrent_import(
            client, harness, url + "/import", request, replay_headers
        )
        assert first.status_code == HTTPStatus.OK, first.text
        assert retry.status_code == HTTPStatus.OK, retry.text
        assert first.json() == retry.json() == {"created": 1}
        committed = (await client.get(f"/api/metadata/objects/{BUSINESS}")).json()
        assert committed["modelRevision"] != case.model_revision
        translated = await client.get("/api/ui/translations/en")
        assert (
            translated.json()["entities"][BUSINESS]["fields"]["sourceNote"]
            == "Примечание"
        )
        replayed = await client.post(
            url + "/import", json=request, headers=replay_headers
        )
        assert replayed.status_code == HTTPStatus.OK, replayed.text
        assert replayed.json() == first.json()
        altered = request | {
            "rows": [["Different", "note", date, changed, "16.09.2026"]]
        }
        conflict = await client.post(
            url + "/import", json=altered, headers=replay_headers
        )
        assert conflict.status_code == HTTPStatus.CONFLICT, conflict.text
        assert (
            await client.get(f"/api/metadata/objects/{BUSINESS}")
        ).json() == committed
        [record] = (
            await client.post(url + "/query", headers=case.admin_headers, json={})
        ).json()["items"]
        assert record["values"]["sourceNote"] == "note"
        assert record["values"]["sourceDate"] == "2026-09-16"
        assert record["createdAt"] == record["updatedAt"]
        assert record["createdAt"].replace("+00:00", "Z") == "2026-09-16T10:36:55Z"

    run_http_scenario(scenario, timeout=100)


def test_import_preview_checks_create_requirements_without_writes() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        key = "ImportRequiredValues"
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
                                "quantity": {"type": "integer", "required": True},
                                "enabled": {"type": "boolean", "defaultValue": True},
                                "category": {
                                    "type": "short_text",
                                    "required": True,
                                    "defaultValue": "General",
                                },
                                "detail": {
                                    "type": "short_text",
                                    "rules": {
                                        "required": [
                                            {
                                                "field": "enabled",
                                                "op": "eq",
                                                "value": True,
                                            }
                                        ],
                                    },
                                },
                            },
                        }
                    )
                ],
            )
        revision = (await client.get(f"/api/metadata/objects/{key}")).json()[
            "modelRevision"
        ]
        url = f"/api/records/{key}"
        request = {
            "modelRevision": revision,
            "headers": ["Quantity", "Detail"],
            "mapping": [
                {"column": 0, "field": "quantity"},
                {"column": 1, "field": "detail"},
            ],
            "rows": [["", "Genuine detail"], [0, ""], [0, "Genuine detail"]],
        }
        headers = case.admin_headers
        preview = await client.post(
            url + "/import/preview", headers=headers, json=request
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        invalid_rows = [(2, "quantity"), (3, "detail")]
        expected: list[dict[str, object]] = [
            {
                "key": "importErrorRequiredScalar",
                "values": [],
                "row": row,
                "field": field,
            }
            for row, field in invalid_rows
        ]
        assert preview.json()["invalidRows"] == len(expected)
        assert preview.json()["errors"] == expected

        apply = await client.post(url + "/import", headers=headers, json=request)
        assert apply.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, apply.text
        assert apply.json()["error"]["details"]["validationMessage"] == expected[0]
        assert (await client.post(url + "/query", headers=headers, json={})).json()[
            "total"
        ] == 0

        request["rows"] = [[0, "Genuine detail"]]
        applied = await client.post(url + "/import", headers=headers, json=request)
        assert applied.status_code == HTTPStatus.OK, applied.text
        [record] = (await client.post(url + "/query", headers=headers, json={})).json()[
            "items"
        ]
        expected_values = {
            "name": "Untitled-01",
            "quantity": 0,
            "enabled": True,
            "category": "General",
            "detail": "Genuine detail",
        }
        assert {
            field: record["values"][field] for field in expected_values
        } == expected_values

        await permission_rules(
            harness,
            case,
            Permission(key, "read", "all"),
            Permission(key, "create", "all"),
            Permission(key, "update", "denied", "detail"),
        )
        await assign_test_role(harness, case)
        member_preview = await client.post(
            url + "/import/preview",
            headers=case.member_headers,
            json=request
            | {
                "headers": ["Quantity"],
                "mapping": [{"column": 0, "field": "quantity"}],
                "rows": [[1]],
            },
        )
        assert member_preview.status_code == HTTPStatus.OK, member_preview.text
        assert member_preview.json()["invalidRows"] == 0
        denied = await client.post(
            url + "/import/preview", headers=case.member_headers, json=request
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text

    run_http_scenario(scenario, timeout=100)


def test_import_matches_visible_labels_and_preserves_ambiguous_names(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        key = "ImportExample"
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
                                "name": {"type": "short_text", "required": True},
                                "customer": {"type": "relation", "required": True},
                                "backup": {
                                    "type": "relation",
                                    "required": True,
                                    "rules": {
                                        "required": [
                                            {
                                                "field": "name",
                                                "op": "ne",
                                                "value": "Needs backup",
                                            }
                                        ]
                                    },
                                },
                                "originalBackup": {"type": "long_text"},
                            },
                            "relations": {
                                field: {
                                    "kind": "many_to_one",
                                    "sourceField": field,
                                    "target": BUSINESS,
                                }
                                for field in ("customer", "backup")
                            },
                        }
                    )
                ],
            )
        target = await create_test_record(client, case, BUSINESS, name="Unique")
        for _ in range(2):
            await create_test_record(client, case, BUSINESS, name="Duplicate")
        revision = (await client.get(f"/api/metadata/objects/{key}")).json()[
            "modelRevision"
        ]
        url = f"/api/records/{key}"
        request = {
            "modelRevision": revision,
            "headers": ["Name", "Customer", "Backup"],
            "mapping": [
                {"column": index, "field": field}
                for index, field in enumerate(("name", "customer", "backup"))
            ],
            "rows": [["First", "Unique", "Duplicate"], ["Second", "Absent", ""]],
        }
        failed = await client.post(
            url + "/import", headers=case.admin_headers, json=request
        )
        assert failed.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, failed.text
        assert "Строка 3, поле customer" in failed.text, failed.text
        assert "Проверьте название" in failed.text
        assert BUSINESS in failed.text
        assert (
            await client.post(url + "/query", headers=case.admin_headers, json={})
        ).json()["total"] == 0
        request["rows"] = [["First", "Unique", "Duplicate"]]
        rejected = request | {"relationFallbacks": {"backup": {"mode": "reject"}}}
        checked = await client.post(
            url + "/import/preview", headers=case.admin_headers, json=rejected
        )
        assert checked.status_code == HTTPStatus.OK, checked.text
        assert checked.json()["invalidRows"] == 1
        assert checked.json()["errors"][0]["key"] == "importErrorUnmatched"
        refusal = await client.post(
            url + "/import", headers=case.admin_headers, json=rejected
        )
        assert refusal.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        explicit = request | {
            "relationFallbacks": {"backup": {"mode": "text", "field": "originalBackup"}}
        }
        preview = await client.post(
            url + "/import/preview", headers=case.admin_headers, json=explicit
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert preview.json()["matches"] == {"matched": 1, "missing": 0, "ambiguous": 1}
        assert preview.json()["invalidRows"] == 0
        mandatory = explicit | {"rows": [["Needs backup", "Unique", "Duplicate"]]}
        invalid = await client.post(
            url + "/import/preview", headers=case.admin_headers, json=mandatory
        )
        assert invalid.status_code == HTTPStatus.OK, invalid.text
        assert invalid.json()["invalidRows"] == 1
        assert invalid.json()["errors"][0]["field"] == "backup"
        assert (
            await client.post(url + "/query", headers=case.admin_headers, json={})
        ).json()["total"] == 0
        success = await client.post(
            url + "/import", headers=case.admin_headers, json=explicit
        )
        assert success.status_code == HTTPStatus.OK, success.text
        [row] = (
            await client.post(url + "/query", headers=case.admin_headers, json={})
        ).json()["items"]
        assert row["values"]["originalBackup"] == "Duplicate"
        anchor = {"objectKey": key, "recordId": row["id"]}
        for field, ids in (("customer", [target["id"]]), ("backup", [])):
            linked = await client.post(
                f"/api/relations/{key}/{field}/query",
                headers=case.admin_headers,
                json={
                    "anchor": anchor,
                    "direction": "forward",
                    "query": {},
                },
            )
            assert linked.status_code == HTTPStatus.OK, linked.text
            assert [item["id"] for item in linked.json()["items"]] == ids

    run_http_scenario(scenario, timeout=100)


def test_user_relation_fallback() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        system = await (await harness.container.get(VirtualIdentities)).ensure_system()
        key = "ImportUserExample"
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
                                "assignedUser": {"type": "relation", "required": True},
                            },
                            "relations": {
                                "assignedUser": {
                                    "kind": "many_to_one",
                                    "sourceField": "assignedUser",
                                    "target": "User",
                                }
                            },
                        }
                    )
                ],
            )
        revision = (await client.get(f"/api/metadata/objects/{key}")).json()[
            "modelRevision"
        ]
        url = f"/api/records/{key}"
        for name, source, options, expected in (
            ("Matched", "Member", {}, case.member_id),
            ("Default", "unknown", {}, system.id),
            ("Current", "unknown", {"userFallback": "currentUser"}, case.admin_id),
            (
                "Administrator",
                "unknown",
                {"userFallback": "administrator"},
                case.admin_id,
            ),
        ):
            response = await client.post(
                url + "/import",
                headers=case.admin_headers,
                json={
                    "modelRevision": revision,
                    "headers": ["Name", "Owner"],
                    "mapping": [
                        {"column": 0, "field": "name"},
                        {"column": 1, "field": "assignedUser"},
                    ],
                    "rows": [[name, source]],
                    **options,
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            page = await client.post(
                url + "/query",
                headers=case.admin_headers,
                json={"filters": [{"field": "name", "op": "eq", "value": name}]},
            )
            [record] = page.json()["items"]
            linked = await client.post(
                f"/api/relations/{key}/assignedUser/query",
                headers=case.admin_headers,
                json={
                    "anchor": {"objectKey": key, "recordId": record["id"]},
                    "direction": "forward",
                    "query": {},
                },
            )
            assert linked.status_code == HTTPStatus.OK, linked.text
            assert [item["id"] for item in linked.json()["items"]] == [str(expected)]

    run_http_scenario(scenario, timeout=100)
