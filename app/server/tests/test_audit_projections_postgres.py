"""Audit regressions for protected administrators and bounded label projections."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.models import Permission
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    assign_test_role,
    current_policy_revision,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import password_value
from tests.test_relations_postgres import create_test_record, prepare_test_records

if TYPE_CHECKING:
    import httpx

    from mp_crm.core.access.models import PermissionScope
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PRIVATE_VALUE = "private"
VISIBLE_VALUE = "shown"


def test_delegated_user_manager_cannot_reset_or_block_system_administrator() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness, case, Permission("$admin.users", "update", "all")
        )
        await assign_test_role(harness, case)
        writer = await harness.container.get(UserAdministration)
        reader = await harness.container.get(UserReader)
        verifier = await harness.container.get(CredentialVerifier)
        before = await reader.get(case.admin_id, case.admin_id)
        response = await client.post(
            f"/api/iam/users/{case.admin_id}/password-reset",
            headers=case.member_headers,
            json={"expectedVersion": before.version},
        )
        assert response.status_code == HTTPStatus.FORBIDDEN, response.text
        for blocked_value in (True, False):
            response = await client.put(
                f"/api/iam/users/{case.admin_id}/blocked",
                headers=case.member_headers,
                json={"expectedVersion": before.version, "blocked": blocked_value},
            )
            assert response.status_code == HTTPStatus.FORBIDDEN, response.text
        with pytest.raises(IdentityAccessDeniedError):
            await writer.reset_password(
                case.member_id,
                case.admin_id,
                before.version,
                password=password_value() + "new",
            )
        with pytest.raises(IdentityAccessDeniedError):
            await writer.set_blocked(
                case.member_id, case.admin_id, before.version, blocked=True
            )
        assert await reader.get(case.admin_id, case.admin_id) == before
        assert await verifier.verify("admin@example.com", password_value()) is not None
        assert (
            await verifier.verify("admin@example.com", password_value() + "new") is None
        )
        ordinary = await writer.create(
            case.admin_id,
            email="ordinary@example.com",
            display_name="Ordinary",
            password=password_value(),
        )
        reset = await writer.reset_password(
            case.member_id,
            ordinary.id,
            ordinary.version,
            password=password_value() + "new",
        )
        assert (
            await verifier.verify("ordinary@example.com", password_value() + "new")
            is not None
        )
        blocked = await writer.set_blocked(
            case.member_id, ordinary.id, reset.version, blocked=True
        )
        assert blocked.version == reset.version + 1

    run_http_scenario(scenario)


def _definition(key: str) -> dict[str, object]:
    relation_field = "peers" if key == "AuditLeft" else "sources"
    relations: dict[str, object] = {
        "owner": {"kind": "many_to_one", "sourceField": "owner", "target": "User"},
        "group": {"kind": "many_to_one", "sourceField": "group", "target": "Group"},
    }
    if key == "AuditLeft":
        relations["peers"] = {
            "kind": "many_to_many",
            "sourceField": "peers",
            "target": "AuditRight",
            "targetField": "sources",
        }
    return {
        "formatVersion": 2,
        "key": key,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "secret": {"type": "short_text"},
            "owner": {"type": "relation"},
            "group": {"type": "relation"},
            relation_field: {"type": "relation_many"},
        },
        "relations": relations,
        "access": {"ownerField": "owner", "groupField": "group"},
    }


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("scope", ["denied", "own", "group", "all"])
@pytest.mark.parametrize("hidden", [False, True])
def test_relation_labels_follow_visible_endpoint_and_preserve_restricted_rows(
    *, reverse: bool, scope: PermissionScope, hidden: bool
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [
                    parse_definition(_definition(key))
                    for key in ("AuditLeft", "AuditRight")
                ],
            )
        anchor_key, target_key = (
            ("AuditRight", "AuditLeft") if reverse else ("AuditLeft", "AuditRight")
        )
        anchor = await create_test_record(client, case, anchor_key)
        foreign = await create_test_record(
            client, case, target_key, name="Foreign", secret=PRIVATE_VALUE
        )
        own = await create_test_record(
            client,
            case,
            target_key,
            name="Visible",
            secret=VISIBLE_VALUE,
            owner=str(case.admin_id if scope == "group" else case.member_id),
            group=str(case.group_id),
        )
        for target in (foreign, own):
            current = await client.get(
                f"/api/records/{anchor_key}/{anchor['id']}", headers=case.admin_headers
            )
            linked = await client.post(
                "/api/relations/AuditLeft/peers/link",
                headers=case.admin_headers,
                json={
                    "anchor": {"objectKey": anchor_key, "recordId": anchor["id"]},
                    "target": {"objectKey": target_key, "recordId": target["id"]},
                    "direction": "reverse" if reverse else "forward",
                    "expectedVersion": current.json()["version"],
                    "modelRevision": anchor["modelRevision"],
                },
            )
            assert linked.status_code == HTTPStatus.OK, linked.text
        field = "sources" if reverse else "peers"
        rules = [
            Permission(anchor_key, "read", "all"),
            Permission(target_key, "read", scope),
        ]
        if hidden:
            rules.append(Permission(anchor_key, "read", "denied", field))
        await permission_rules(harness, case, *rules)
        await assign_test_role(harness, case)
        bindings = await harness.container.get(AccessBindings)
        await bindings.set(
            case.admin_id,
            BindingChange(
                "group_member",
                case.group_id,
                case.member_id,
                await current_policy_revision(harness),
                enabled=True,
            ),
        )
        metadata = await client.get(
            f"/api/metadata/objects/{anchor_key}", headers=case.member_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        assert (
            any(item["field"] == field for item in metadata.json()["relations"])
            is not hidden
        )
        response = await client.post(
            "/api/relations/AuditLeft/peers/query",
            headers=case.member_headers,
            json={
                "anchor": {"objectKey": anchor_key, "recordId": anchor["id"]},
                "direction": "reverse" if reverse else "forward",
                "query": {},
            },
        )
        if hidden:
            assert response.status_code == HTTPStatus.FORBIDDEN, response.text
            return
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["total"] == len((foreign, own))
        records = {item["id"]: item for item in response.json()["items"]}
        for record, readable in ((foreign, scope == "all"), (own, scope != "denied")):
            item = records[record["id"]]
            assert item.get("referenceReadable", True) is readable
            if readable:
                assert item["values"]["secret"] in {"private", "shown"}
            else:
                assert item["referenceLabel"] in {"Foreign", "Visible"}
                assert item["values"] == {}
                assert item["createdBy"] is None
                denied = await client.get(
                    f"/api/records/{target_key}/{record['id']}",
                    headers=case.member_headers,
                )
                assert denied.status_code in {
                    HTTPStatus.FORBIDDEN,
                    HTTPStatus.NOT_FOUND,
                }

    run_http_scenario(scenario)


def test_identity_authors_require_anchor_read_without_granting_user_cards() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await assign_test_role(harness, case)
        path = f"/api/records/Role/{case.role_id}/authors"
        denied = await client.get(path, headers=case.member_headers)
        assert denied.status_code == HTTPStatus.FORBIDDEN
        await permission_rules(harness, case, Permission("$admin.roles", "read", "all"))
        visible = await client.get(path, headers=case.member_headers)
        assert visible.status_code == HTTPStatus.OK, visible.text
        assert visible.json()["createdBy"] == {
            "id": str(case.admin_id),
            "label": "Owner",
            "readable": False,
            "image": None,
        }
        assert (
            await client.get(
                f"/api/iam/users/{case.admin_id}", headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_authors_are_preserved_with_bounded_labels_without_user_card_access() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        record = await create_test_record(client, case)
        await permission_rules(harness, case, Permission("RelationTask", "read", "all"))
        await assign_test_role(harness, case)
        path = f"/api/records/RelationTask/{record['id']}"
        visible = await client.get(path, headers=case.member_headers)
        assert visible.json()["createdBy"] == str(case.admin_id)
        assert visible.json()["updatedBy"] == str(case.admin_id)
        authors = await client.get(path + "/authors", headers=case.member_headers)
        assert authors.status_code == HTTPStatus.OK, authors.text
        assert authors.json() == {
            "createdBy": {
                "id": str(case.admin_id),
                "label": "Owner",
                "readable": False,
                "image": None,
            },
            "updatedBy": {
                "id": str(case.admin_id),
                "label": "Owner",
                "readable": False,
                "image": None,
            },
        }
        assert (
            await client.get(
                f"/api/iam/users/{case.admin_id}", headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN
        await permission_rules(harness, case, Permission("RelationTask", "read", "own"))
        assert (
            await client.get(path + "/authors", headers=case.member_headers)
        ).status_code == HTTPStatus.NOT_FOUND
        await permission_rules(
            harness,
            case,
            Permission("RelationTask", "read", "all"),
            Permission("$admin.users", "read", "all"),
        )
        permitted = await client.get(path + "/authors", headers=case.member_headers)
        assert permitted.status_code == HTTPStatus.OK, permitted.text
        assert permitted.json()["createdBy"]["readable"] is True

    run_http_scenario(scenario)
