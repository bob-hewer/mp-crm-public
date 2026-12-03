"""Vue picker integration uses the same scoped query and session boundary."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.models import Permission
from tests.test_access_postgres import assign_test_role, permission_rules
from tests.test_auth_postgres import run_http_scenario
from tests.test_relations_postgres import (
    SOURCE,
    RelationTestMutation,
    change_test_record,
    create_test_record,
    prepare_test_records,
)

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_picker_lists_unlinked_records_without_mutating_relations() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        anchor = await create_test_record(client, case)
        target = await create_test_record(client, case, "RelationProject")
        body = {
            "anchor": {"objectKey": SOURCE, "recordId": anchor["id"]},
            "query": {"limit": 1, "offset": 0},
        }
        candidates = await client.post(
            f"/api/relations/{SOURCE}/project/candidates",
            headers=case.admin_headers,
            json=body,
        )
        assert candidates.status_code == HTTPStatus.OK, candidates.text
        assert candidates.json()["items"][0]["id"] == target["id"]
        related = await client.post(
            f"/api/relations/{SOURCE}/project/query",
            headers=case.admin_headers,
            json=body,
        )
        assert related.status_code == HTTPStatus.OK
        assert related.json()["items"] == []
        current = await client.get(
            f"/api/records/{SOURCE}/{anchor['id']}", headers=case.admin_headers
        )
        assert current.json()["version"] == anchor["version"]

    run_http_scenario(scenario)


def test_owner_picker_uses_user_reference_read_not_generic_system_crud() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        anchor = await create_test_record(client, case)
        response = await client.post(
            f"/api/relations/{SOURCE}/owner/candidates",
            headers=case.admin_headers,
            json={"anchor": {"objectKey": SOURCE, "recordId": anchor["id"]}},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert str(case.admin_id) not in {row["id"] for row in response.json()["items"]}
        assert "passwordHash" not in response.text
        assert "password_hash" not in response.text
        denied = await client.post(
            "/api/records/User",
            headers=case.admin_headers,
            json={
                "modelRevision": anchor["modelRevision"],
                "values": {"displayName": "No generic User creation"},
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_picker_cannot_probe_hidden_targets_or_hidden_anchor() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        hidden = await create_test_record(client, case)
        await permission_rules(
            harness,
            case,
            Permission(SOURCE, "read", "own"),
            Permission(SOURCE, "update", "own"),
            Permission(SOURCE, "relate", "own"),
            Permission("RelationProject", "read", "all"),
        )
        await assign_test_role(harness, case)
        response = await client.post(
            f"/api/relations/{SOURCE}/project/candidates",
            headers=case.member_headers,
            json={"anchor": {"objectKey": SOURCE, "recordId": hidden["id"]}},
        )
        assert response.status_code in {HTTPStatus.FORBIDDEN, HTTPStatus.NOT_FOUND}

    run_http_scenario(scenario)


def test_polymorphic_metadata_filters_targets_and_reports_cardinality() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        await permission_rules(
            harness,
            case,
            Permission(SOURCE, "read", "all"),
            Permission("RelationProject", "read", "all"),
            Permission("RelationTag", "read", "denied"),
        )
        await assign_test_role(harness, case)
        response = await client.get(
            f"/api/metadata/objects/{SOURCE}", headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        parent = next(
            item for item in response.json()["relations"] if item["key"] == "parent"
        )
        assert parent["relatedObjects"] == ["RelationProject", "RelationTag"]
        assert parent["cardinality"] == "one"
        assert "RelationTag" not in str(response.json()["valuesSchemas"])

    run_http_scenario(scenario)


def test_picker_requires_session_csrf_and_an_allowlisted_target() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        anchor = await create_test_record(client, case)
        body = {
            "anchor": {"objectKey": SOURCE, "recordId": anchor["id"]},
            "relatedObject": "User",
        }
        invalid = await client.post(
            f"/api/relations/{SOURCE}/parent/candidates",
            headers=case.admin_headers,
            json=body,
        )
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        unsafe = await client.post(
            f"/api/relations/{SOURCE}/project/candidates",
            json={"anchor": body["anchor"]},
        )
        assert unsafe.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_draft_picker_uses_create_acl_and_reference_scoped_candidates() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        target = await create_test_record(client, case, "RelationProject")
        response = await client.post(
            "/api/relations/draft-candidates",
            headers=case.admin_headers,
            json={
                "objectKey": SOURCE,
                "fieldKey": "project",
                "relatedObject": "RelationProject",
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert target["id"] in {row["id"] for row in response.json()["items"]}
        incompatible = await client.post(
            "/api/relations/draft-candidates",
            headers=case.admin_headers,
            json={"objectKey": SOURCE, "fieldKey": "project", "relatedObject": "User"},
        )
        assert incompatible.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        labels = await client.post(
            "/api/records/User/labels",
            headers=case.admin_headers,
            json={"ids": [str(case.admin_id)]},
        )
        assert labels.status_code == HTTPStatus.OK, labels.text
        assert "password" not in labels.text.lower()

    run_http_scenario(scenario)


def test_soft_delete_restores_row_and_batch_conflict_rolls_back() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        first = await create_test_record(client, case, "RelationProject")
        second = await create_test_record(client, case, "RelationProject")
        response = await client.post(
            "/api/records/RelationProject/delete-many",
            headers=case.admin_headers,
            json={
                "modelRevision": first["modelRevision"],
                "records": [
                    {"id": first["id"], "expectedVersion": first["version"]},
                    {"id": second["id"], "expectedVersion": second["version"] + 1},
                ],
            },
        )
        assert response.status_code == HTTPStatus.CONFLICT, response.text
        for record in (first, second):
            found = await client.get(
                f"/api/records/RelationProject/{record['id']}",
                headers=case.admin_headers,
            )
            assert found.status_code == HTTPStatus.OK
            assert found.json()["version"] == record["version"]
        deleted = await client.post(
            f"/api/records/RelationProject/{first['id']}/delete",
            headers=case.admin_headers,
            json={
                "modelRevision": first["modelRevision"],
                "expectedVersion": first["version"],
            },
        )
        assert deleted.status_code == HTTPStatus.OK, deleted.text
        missing = await client.get(
            f"/api/records/RelationProject/{first['id']}", headers=case.admin_headers
        )
        assert missing.status_code == HTTPStatus.NOT_FOUND
        trashed = await client.get(
            f"/api/records/RelationProject/trash/{first['id']}",
            headers=case.admin_headers,
        )
        assert trashed.status_code == HTTPStatus.OK, trashed.text
        restored = await client.post(
            f"/api/records/RelationProject/{first['id']}/restore",
            headers=case.admin_headers,
            json={
                "modelRevision": first["modelRevision"],
                "expectedVersion": trashed.json()["version"],
            },
        )
        assert restored.status_code == HTTPStatus.OK, restored.text
        assert restored.json()["deletedAt"] is None

    run_http_scenario(scenario)


@pytest.mark.parametrize(
    ("key", "target_key", "operation"),
    [("items", "RelationItem", "link"), ("detail", "RelationDetail", "set")],
)
def test_candidates_exclude_occupied_and_draft_selected_before_pagination(
    key: str,
    target_key: str,
    operation: str,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        owner = await create_test_record(client, case)
        anchor = await create_test_record(client, case)
        occupied = await create_test_record(client, case, target_key)
        selected = await create_test_record(client, case, target_key)
        available = await create_test_record(client, case, target_key)
        bound = await change_test_record(
            client,
            case,
            key,
            owner,
            RelationTestMutation(target=occupied, op=operation),
        )
        assert bound.status_code == HTTPStatus.OK, bound.text
        excluded = [{"objectKey": target_key, "recordId": selected["id"]}]
        for path, address in (
            (
                f"/api/relations/{SOURCE}/{key}/candidates",
                {
                    "anchor": {"objectKey": SOURCE, "recordId": anchor["id"]},
                },
            ),
            (
                "/api/relations/draft-candidates",
                {
                    "objectKey": SOURCE,
                    "fieldKey": key,
                },
            ),
        ):
            response = await client.post(
                path,
                headers=case.admin_headers,
                json={
                    **address,
                    "relatedObject": target_key,
                    "selected": excluded,
                    "query": {"limit": 1, "offset": 0},
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert response.json()["total"] == 1
            assert [item["id"] for item in response.json()["items"]] == [
                available["id"]
            ]
        # A stale picker or direct request cannot steal the occupied endpoint.
        conflict = await change_test_record(
            client,
            case,
            key,
            anchor,
            RelationTestMutation(target=occupied, op=operation),
        )
        assert conflict.status_code == HTTPStatus.CONFLICT, conflict.text

    run_http_scenario(scenario)


def test_reverse_occupancy_and_forward_shared_candidates() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        first = await create_test_record(client, case, "RelationProject")
        second = await create_test_record(client, case, "RelationProject")
        task = await create_test_record(client, case, project=first["id"])
        for project in (first, second):
            response = await client.post(
                f"/api/relations/{SOURCE}/project/candidates",
                headers=case.admin_headers,
                json={
                    "anchor": {
                        "objectKey": "RelationProject",
                        "recordId": project["id"],
                    },
                    "direction": "reverse",
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert response.json()["total"] == 0
        other_task = await create_test_record(client, case)
        for anchor, expected in (
            (task, {second["id"]}),
            (other_task, {first["id"], second["id"]}),
        ):
            response = await client.post(
                f"/api/relations/{SOURCE}/project/candidates",
                headers=case.admin_headers,
                json={
                    "anchor": {"objectKey": SOURCE, "recordId": anchor["id"]},
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text
            assert {item["id"] for item in response.json()["items"]} == expected

    run_http_scenario(scenario)


def test_relation_write_schemas_enable_forms_and_presets_without_acl_leaks() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        response = await client.get(
            f"/api/metadata/objects/{SOURCE}", headers=case.admin_headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        schemas = response.json()["valuesSchemas"]
        for mode in ("create", "patch"):
            fields = schemas[mode]["properties"]
            assert fields["project"]["anyOf"][0]["format"] == "uuid"
            collection = (
                fields["tags"] if mode == "create" else fields["tags"]["oneOf"][0]
            )
            assert collection["type"] == "array"
            assert "maxItems" not in collection
            if mode == "patch":
                delta = fields["tags"]["oneOf"][1]
                assert delta["required"] == ["add", "remove"]
                assert delta["additionalProperties"] is False
                assert delta["properties"]["add"]["items"]["format"] == "uuid"
            assert (
                fields["parent"]["anyOf"][0]["properties"]["recordId"]["format"]
                == "uuid"
            )
            assert "owner" in fields
        assert "project" not in schemas["read"]["properties"]
        await permission_rules(
            harness,
            case,
            Permission(SOURCE, "read", "all"),
            Permission(SOURCE, "create", "all"),
            Permission(SOURCE, "update", "all"),
            Permission(SOURCE, "relate", "all"),
            Permission("RelationProject", "read", "all"),
            Permission("RelationTag", "read", "denied"),
        )
        await assign_test_role(harness, case)
        response = await client.get(
            f"/api/metadata/objects/{SOURCE}", headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        fields = response.json()["valuesSchemas"]["create"]["properties"]
        assert "project" in fields
        assert "owner" not in fields
        assert fields["parent"]["anyOf"][0]["properties"]["objectKey"]["enum"] == [
            "RelationProject"
        ]
        assert "RelationTag" not in str(response.json()["valuesSchemas"])

    run_http_scenario(scenario)


def test_filtered_creation_intersects_allowed_ids_with_current_record_scope() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        target = SOURCE
        await permission_rules(
            harness,
            case,
            Permission("RelationProject", "create", "all"),
            Permission("RelationProject", "read", "all"),
            Permission(target, "create", "all"),
            Permission(target, "read", "own"),
        )
        await assign_test_role(harness, case)
        closed = await create_test_record(client, case, target)
        allowed = await create_test_record(
            client, case, target, owner=str(case.member_id)
        )
        await create_test_record(client, case, target, owner=str(case.member_id))
        base = {
            "objectKey": "RelationProject",
            "fieldKey": "tasks",
            "relatedObject": target,
        }
        for ids, expected in [
            ([closed["id"], allowed["id"]], [allowed["id"]]),
            ([], []),
        ]:
            response = await client.post(
                "/api/relations/draft-candidates",
                headers=case.member_headers,
                json={**base, "allowedIds": ids},
            )
            assert response.is_success, response.text
            assert [row["id"] for row in response.json()["items"]] == expected
            assert response.json()["total"] == len(expected)

    run_http_scenario(scenario)
