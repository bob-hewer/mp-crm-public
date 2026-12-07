"""Destructive metadata acceptance runs only against disposable PostgreSQL."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import inspect

from mp_crm.records.index_definitions import physical_index_name
from tests.test_auth_postgres import run_http_scenario
from tests.test_relations_postgres import (
    SOURCE,
    create_test_record,
    prepare_test_records,
)

if TYPE_CHECKING:
    from pathlib import Path

    import httpx
    from sqlalchemy import Connection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ROOT = "/api/admin/configuration"


async def publication(
    client: httpx.AsyncClient, bundle: dict[str, object], headers: dict[str, str]
) -> httpx.Response:
    preview = await client.post(
        ROOT + "/plan", headers=headers, json={"bundle": bundle}
    )
    assert preview.status_code == HTTPStatus.OK, preview.text
    plan = preview.json()
    return await client.post(
        ROOT + "/publish",
        headers=headers,
        json={
            "bundle": bundle,
            "expectedRevision": plan["baseRevision"],
            "expectedSourceDigest": plan["sourceDigest"],
        },
    )


async def lifecycle(  # noqa: PLR0913 - explicit lifecycle test command
    client: httpx.AsyncClient,
    headers: dict[str, str],
    kind: str,
    key: str,
    operation: str,
    *,
    object_key: str = SOURCE,
) -> httpx.Response:
    exported = await client.get(ROOT + "/export", headers=headers)
    return await client.post(
        ROOT + "/lifecycle",
        headers=headers,
        json={
            "objectKey": object_key,
            "kind": kind,
            "key": key,
            "operation": operation,
            "expectedRevision": exported.json()["revision"],
            "confirmation": key,
        },
    )


def test_field_soft_recreation_retains_data_and_hard_removal_drops_column(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await prepare_test_records(client, harness)
        preserved = {"secret": "Preserved value"}
        record = await create_test_record(client, case, secret=preserved["secret"])
        for operation in ("archive", "restore", "soft"):
            result = await lifecycle(
                client, case.admin_headers, "field", "secret", operation
            )
            assert result.status_code == HTTPStatus.OK, result.text
        denied = await lifecycle(
            client, case.admin_headers, "field", "secret", "restore"
        )
        assert denied.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, denied.text
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        entity = next(item for item in bundle["entities"] if item["key"] == SOURCE)
        entity["fields"]["secret"] = {"type": "short_text"}
        recreated = await publication(client, bundle, case.admin_headers)
        assert recreated.status_code == HTTPStatus.OK, recreated.text
        found = await client.get(f"/api/records/{SOURCE}/{record['id']}")
        assert found.json()["values"].get("secret") == "Preserved value"
        deleted = await lifecycle(client, case.admin_headers, "field", "secret", "hard")
        assert deleted.status_code == HTTPStatus.OK, deleted.text
        async with harness.database.engine.connect() as connection:
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns("record_" + SOURCE)
            )
        assert "secret" not in {column["name"] for column in columns}

    run_http_scenario(scenario)


def test_archiving_field_removes_only_its_declared_indexes(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await prepare_test_records(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        entity = next(item for item in bundle["entities"] if item["key"] == SOURCE)
        entity["indexes"] = [
            {"key": "secretName", "fields": ["secret", "name"]},
            {"key": "keepName", "fields": ["name"]},
        ]
        published = await publication(client, bundle, case.admin_headers)
        assert published.status_code == HTTPStatus.OK, published.text

        def indexes(sync: Connection) -> dict[tuple[str | None, ...], str | None]:
            return {
                tuple(index["column_names"]): index["name"]
                for index in inspect(sync).get_indexes("record_" + SOURCE)
            }

        async with harness.database.engine.connect() as connection:
            before = await connection.run_sync(indexes)
        assert before[("secret", "name")] == physical_index_name(SOURCE, "secretName")
        archived = await lifecycle(
            client, case.admin_headers, "field", "secret", "archive"
        )
        assert archived.status_code == HTTPStatus.OK, archived.text
        async with harness.database.engine.connect() as connection:
            after = await connection.run_sync(indexes)
        assert ("secret", "name") not in after
        assert after[("name",)] == before[("name",)]

    run_http_scenario(scenario)


@pytest.mark.parametrize("kind", ["field", "relation"])
def test_relation_lifecycle_changes_both_endpoints_atomically(
    tmp_path: Path, kind: str
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await prepare_test_records(client, harness)
        project = await create_test_record(client, case, "RelationProject")
        task = await create_test_record(client, case, project=project["id"])
        for operation in ("archive", "restore"):
            result = await lifecycle(
                client, case.admin_headers, kind, "project", operation
            )
            assert result.status_code == HTTPStatus.OK, result.text
        page = await client.post(
            f"/api/relations/{SOURCE}/project/query",
            headers=case.admin_headers,
            json={"anchor": {"objectKey": SOURCE, "recordId": task["id"]}},
        )
        assert [row["id"] for row in page.json()["items"]] == [project["id"]]
        deleted = await lifecycle(client, case.admin_headers, kind, "project", "hard")
        assert deleted.status_code == HTTPStatus.OK, deleted.text
        entities = {item["key"]: item for item in deleted.json()["bundle"]["entities"]}
        assert "project" not in entities[SOURCE]["fields"]
        assert "tasks" not in entities["RelationProject"]["fields"]
        assert (
            await client.get(f"/api/records/{SOURCE}/{task['id']}")
        ).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_object_archive_restore_and_hard_delete_are_fenced(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await prepare_test_records(client, harness)
        record = await create_test_record(client, case)
        for operation in ("archive", "restore"):
            response = await lifecycle(
                client, case.admin_headers, "object", SOURCE, operation
            )
            assert response.status_code == HTTPStatus.OK, response.text
        export = (await client.get(ROOT + "/export")).json()
        body = {
            "kind": "object",
            "objectKey": SOURCE,
            "key": SOURCE,
            "operation": "hard",
            "expectedRevision": export["revision"],
            "confirmation": "wrong",
        }
        rejected = await client.post(
            ROOT + "/lifecycle", headers=case.admin_headers, json=body
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        forbidden = await client.post(
            ROOT + "/lifecycle", headers=case.member_headers, json=body
        )
        assert forbidden.status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.get(f"/api/records/{SOURCE}/{record['id']}")
        ).status_code == HTTPStatus.OK
        deleted = await lifecycle(client, case.admin_headers, "object", SOURCE, "hard")
        assert deleted.status_code == HTTPStatus.OK, deleted.text
        assert SOURCE not in {
            item["key"] for item in deleted.json()["bundle"]["entities"]
        }
        async with harness.database.engine.connect() as connection:
            names = await connection.run_sync(
                lambda sync: inspect(sync).get_table_names()
            )
        assert "record_" + SOURCE not in names

    run_http_scenario(scenario)


def test_deletion_recalculates_rollup_and_schema_dependencies_fail_atomically(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await prepare_test_records(client, harness)
        bundle = (await client.get(ROOT + "/export")).json()["bundle"]
        project = next(
            item for item in bundle["entities"] if item["key"] == "RelationProject"
        )
        project["fields"]["total"] = {
            "type": "rollup",
            "config": {"calculation": {"path": "tasks.priority", "aggregate": "sum"}},
        }
        saved = await publication(client, bundle, case.admin_headers)
        assert saved.status_code == HTTPStatus.OK, saved.text
        parent = await create_test_record(client, case, "RelationProject")
        child = await create_test_record(
            client, case, project=parent["id"], priority=10
        )
        before = await client.get(f"/api/records/RelationProject/{parent['id']}")
        assert str(before.json()["values"]["total"]).startswith("10")
        exported = (await client.get(ROOT + "/export")).json()
        blocked = await lifecycle(
            client, case.admin_headers, "field", "priority", "hard"
        )
        assert blocked.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, blocked.text
        assert (await client.get(ROOT + "/export")).json()["revision"] == exported[
            "revision"
        ]
        deleted = await client.post(
            f"/api/records/{SOURCE}/{child['id']}/delete",
            headers=case.admin_headers,
            json={
                "expectedVersion": child["version"],
                "modelRevision": child["modelRevision"],
            },
        )
        assert deleted.status_code == HTTPStatus.OK, deleted.text
        after = await client.get(f"/api/records/RelationProject/{parent['id']}")
        assert float(after.json()["values"]["total"]) == 0
        assert after.json()["version"] > before.json()["version"]
        # Archived computed metadata retains its native storage type and restores.
        for operation in ("archive", "restore"):
            result = await lifecycle(
                client,
                case.admin_headers,
                "field",
                "total",
                operation,
                object_key="RelationProject",
            )
            assert result.status_code == HTTPStatus.OK, result.text

    run_http_scenario(scenario)


def test_soft_object_and_relation_recreation_keep_ids_and_edges(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await prepare_test_records(client, harness)
        project = await create_test_record(client, case, "RelationProject")
        task = await create_test_record(client, case, project=project["id"])
        deleted = await lifecycle(
            client, case.admin_headers, "relation", "project", "soft"
        )
        assert deleted.status_code == HTTPStatus.OK, deleted.text
        bundle = deleted.json()["bundle"]
        entities = {item["key"]: item for item in bundle["entities"]}
        for document in (
            entities[SOURCE]["relations"]["project"],
            entities[SOURCE]["fields"]["project"],
            entities["RelationProject"]["fields"]["tasks"],
        ):
            document.pop("deleted", None)
            document["archived"] = False
        restored = await publication(client, bundle, case.admin_headers)
        assert restored.status_code == HTTPStatus.OK, restored.text
        deleted = await lifecycle(client, case.admin_headers, "object", SOURCE, "soft")
        assert deleted.status_code == HTTPStatus.OK, deleted.text
        refused = await lifecycle(
            client, case.admin_headers, "object", SOURCE, "restore"
        )
        assert refused.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        bundle = deleted.json()["bundle"]
        entity = next(item for item in bundle["entities"] if item["key"] == SOURCE)
        entity.pop("deleted")
        entity["archived"] = False
        restored = await publication(client, bundle, case.admin_headers)
        assert restored.status_code == HTTPStatus.OK, restored.text
        row = await client.get(f"/api/records/{SOURCE}/{task['id']}")
        assert row.status_code == HTTPStatus.OK, row.text
        page = await client.post(
            f"/api/relations/{SOURCE}/project/query",
            headers=case.admin_headers,
            json={"anchor": {"objectKey": SOURCE, "recordId": task["id"]}},
        )
        assert [item["id"] for item in page.json()["items"]] == [project["id"]]

    run_http_scenario(scenario)


def test_parent_allowlist_update_is_preflighted_and_preserves_edges(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        # Existing generated inverse keys are immutable. This fixture exercises
        # narrowing a forward-only relation and its row-level edge preflight.
        case = await prepare_test_records(client, harness, parent_inverse="none")
        project = await create_test_record(client, case, "RelationProject")
        record = await create_test_record(
            client,
            case,
            parent={"objectKey": "RelationProject", "recordId": project["id"]},
        )
        exported = (await client.get(ROOT + "/export")).json()
        bundle = exported["bundle"]
        entity = next(item for item in bundle["entities"] if item["key"] == SOURCE)
        relation = entity["relations"]["parent"]
        relation["allowedTargets"] = ["RelationTag"]
        rejected = await client.post(
            ROOT + "/plan", headers=case.admin_headers, json={"bundle": bundle}
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, rejected.text
        assert (await client.get(ROOT + "/export")).json()["revision"] == exported[
            "revision"
        ]
        relation["allowedTargets"] = ["RelationProject"]
        changed = await publication(client, bundle, case.admin_headers)
        assert changed.status_code == HTTPStatus.OK, changed.text
        page = await client.post(
            f"/api/relations/{SOURCE}/parent/query",
            headers=case.admin_headers,
            json={
                "anchor": {"objectKey": SOURCE, "recordId": record["id"]},
                "relatedObject": "RelationProject",
            },
        )
        assert [item["id"] for item in page.json()["items"]] == [project["id"]]
        relation["allowedTargets"] = [
            "RelationProject",
            "RelationTag",
        ]
        expanded = await publication(client, bundle, case.admin_headers)
        assert expanded.status_code == HTTPStatus.OK, expanded.text

    run_http_scenario(scenario)
