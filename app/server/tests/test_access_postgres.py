"""Deferred acceptance of RBAC, current-session policies and generic record HTTP."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import UUID

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.errors import AccessValidationError, PolicyConflictError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.access.tables import access_tables
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import objects_table, record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from tests.replay_support import replay_key
from tests.test_auth_postgres import COOKIE, login_client, run_http_scenario
from tests.test_identity_postgres import password_value

EXPECTED_VISIBLE_RECORDS = 3


if TYPE_CHECKING:
    from mp_crm.core.access.models import PermissionAction, PermissionScope


if TYPE_CHECKING:
    from pathlib import Path

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
BUSINESS = "AccessExample"


def business_definition() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": BUSINESS,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "secret": {"type": "short_text"},
            "priority": {"type": "integer", "defaultValue": 0},
        },
    }


@dataclass(frozen=True)
class Case:
    admin_id: UUID
    member_id: UUID
    role_id: UUID
    group_id: UUID
    admin_headers: dict[str, str]
    member_headers: dict[str, str]
    model_revision: str


async def setup_access_scenario(
    client: httpx.AsyncClient, harness: IdentityHarness
) -> Case:
    csrf, admin = await login_client(client)
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection, [parse_definition(business_definition())]
        )
    administration = await harness.container.get(UserAdministration)
    member = await administration.create(
        UUID(admin.id),
        email="member@example.com",
        display_name="Member",
        password=password_value(),
    )
    catalogue = await harness.container.get(AccessCatalogue)
    group = await catalogue.create(UUID(admin.id), "Group", {"name": "Production"})
    role = await catalogue.create(UUID(admin.id), "Role", {"name": "Editor"})
    login = await harness.container.get(LoginService)
    grant = await login.login("member@example.com", password_value(), "member-device")
    uow = await harness.container.get(IUnitOfWork)
    authorization = await harness.container.get(RecordAuthorization)

    async def resolve_revision() -> str:
        return (await authorization.resolve(UUID(admin.id), BUSINESS)).model_revision

    revision = await uow.execute(resolve_revision)
    return Case(
        UUID(admin.id),
        member.id,
        role.id,
        group.id,
        {"X-CSRF-Token": csrf},
        {
            "Cookie": f"{COOKIE}={grant.token}",
            "X-CSRF-Token": grant.csrf_token,
        },
        revision,
    )


async def current_policy_revision(harness: IdentityHarness) -> int:
    uow = await harness.container.get(IUnitOfWork)
    repository = await harness.container.get(IAccessRepository)
    return await uow.execute(repository.revision)


async def permission_rules(
    harness: IdentityHarness, case: Case, *rules: Permission, role: UUID | None = None
) -> None:
    if not any(rule.object_key in {"$admin.crm", "$admin.tasks"} for rule in rules):
        rules = (*rules, Permission("$admin.crm", "read", "all"))
    policies = await harness.container.get(RolePolicies)
    await policies.replace(
        case.admin_id,
        role or case.role_id,
        await current_policy_revision(harness),
        rules,
    )


async def assign_test_role(
    harness: IdentityHarness, case: Case, *, enabled: bool = True
) -> None:
    service = await harness.container.get(AccessBindings)
    await service.set(
        case.admin_id,
        BindingChange(
            "user_role",
            case.member_id,
            case.role_id,
            await current_policy_revision(harness),
            enabled=enabled,
        ),
    )


def permit_test_user(
    action: str = "read", *, scope: str = "all", field: str | None = None
) -> Permission:
    return Permission(
        BUSINESS,
        cast("PermissionAction", action),
        cast("PermissionScope", scope),
        field,
    )


async def _query(
    client: httpx.AsyncClient, case: Case, payload: dict[str, object] | None = None
) -> httpx.Response:
    return await client.post(
        f"/api/records/{BUSINESS}/query",
        json=payload or {},
        headers=case.member_headers,
    )


def test_business_and_iam_are_default_deny_for_unprivileged_session() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        assert (await _query(client, case)).status_code == HTTPStatus.FORBIDDEN
        for path in (
            "/api/iam/groups",
            "/api/iam/roles",
            f"/api/iam/users/{case.member_id}/roles",
        ):
            assert (
                await client.get(path, headers=case.member_headers)
            ).status_code == HTTPStatus.FORBIDDEN
        response = await client.post(
            "/api/iam/roles",
            headers=case.member_headers,
            json={"values": {"name": "Intruder"}},
        )
        assert response.status_code == HTTPStatus.FORBIDDEN
        response = await client.post(
            "/api/iam/roles",
            headers=case.admin_headers,
            json={"actorId": str(case.admin_id), "values": {"name": "Not created"}},
        )
        assert response.status_code == HTTPStatus.UNPROCESSABLE_CONTENT

    run_http_scenario(scenario)


def test_create_replay_model_fence_and_acl_safe_labels() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        path = f"/api/records/{BUSINESS}"
        headers = case.admin_headers | {"Idempotency-Key": replay_key("create-once")}
        body = {
            "modelRevision": case.model_revision,
            "values": {"name": "Needle customer", "secret": "hidden"},
        }
        first = await client.post(path, headers=headers, json=body)
        replay = await client.post(path, headers=headers, json=body)
        assert first.status_code == HTTPStatus.CREATED, first.text
        assert replay.status_code == HTTPStatus.CREATED, replay.text
        assert replay.json() == first.json()
        conflict = await client.post(
            path,
            headers=headers,
            json=body | {"values": {"name": "Different"}},
        )
        assert conflict.status_code == HTTPStatus.CONFLICT

        other = await client.post(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "Other"},
            },
        )
        assert other.status_code == HTTPStatus.CREATED, other.text
        admin_labels = await client.post(
            path + "/labels",
            headers=case.admin_headers,
            json={"search": "needle"},
        )
        assert [item["label"] for item in admin_labels.json()["items"]] == [
            "Needle customer"
        ]

        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "name"),
        )
        await assign_test_role(harness, case)
        ids = [first.json()["id"], other.json()["id"]]
        member_labels = await client.post(
            path + "/labels",
            headers=case.member_headers,
            json={"ids": ids},
        )
        assert member_labels.status_code == HTTPStatus.OK, member_labels.text
        assert {item["label"] for item in member_labels.json()["items"]} == set(ids)

        changed = business_definition()
        cast("dict[str, object]", changed["fields"])["description"] = {
            "type": "short_text"
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(changed)])
        stale = await client.post(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "Stale client"},
            },
        )
        assert stale.status_code == HTTPStatus.CONFLICT

    run_http_scenario(scenario)


def test_admin_catalogues_use_generic_records_and_protected_state() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        for path, key in (("/api/iam/groups", "Group"), ("/api/iam/roles", "Role")):
            response = await client.post(
                path,
                headers=case.admin_headers,
                json={"values": {"name": "New " + key}},
            )
            assert response.status_code == HTTPStatus.CREATED, response.text
            record = response.json()
            assert record["objectKey"] == key
            assert record["values"]["disabled"] is False
            found = await client.get(
                path, headers=case.admin_headers, params={"search": "New " + key}
            )
            assert found.status_code == HTTPStatus.OK, found.text
            assert record["id"] in {item["id"] for item in found.json()}
            missing = await client.get(
                path, headers=case.admin_headers, params={"search": "no-such-catalogue"}
            )
            assert missing.status_code == HTTPStatus.OK, missing.text
            assert missing.json() == []
            updated = await client.patch(
                f"{path}/{record['id']}",
                headers=case.admin_headers,
                json={
                    "expectedVersion": record["version"],
                    "values": {"description": "Updated"},
                },
            )
            assert updated.status_code == HTTPStatus.OK, updated.text
            forbidden = await client.patch(
                f"{path}/{record['id']}",
                headers=case.admin_headers,
                json={
                    "expectedVersion": updated.json()["version"],
                    "values": {"disabled": True},
                },
            )
            assert forbidden.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        assert (
            await client.post(
                "/api/iam/groups",
                headers=case.admin_headers,
                json={"values": {"name": "Production"}},
            )
        ).status_code == HTTPStatus.CONFLICT

    run_http_scenario(scenario)


def test_direct_role_enables_real_record_lifecycle() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            *(
                permit_test_user(action)
                for action in ("read", "create", "update", "archive", "restore")
            ),
        )
        await assign_test_role(harness, case)
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.member_headers,
            json={"modelRevision": case.model_revision, "values": {"name": "First"}},
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        record = created.json()
        assert record["createdBy"] == str(case.member_id)
        assert record["updatedBy"] == str(case.member_id)
        path = f"/api/records/{BUSINESS}/{record['id']}"
        updated = await client.patch(
            path,
            headers=case.member_headers,
            json={
                "expectedVersion": record["version"],
                "modelRevision": record["modelRevision"],
                "values": {"name": "Second"},
            },
        )
        assert updated.status_code == HTTPStatus.OK, updated.text
        assert updated.json()["createdBy"] == str(case.member_id)
        assert updated.json()["updatedBy"] == str(case.member_id)
        version = updated.json()["version"]
        no_op = await client.patch(
            path,
            headers=case.member_headers,
            json={
                "expectedVersion": version,
                "modelRevision": record["modelRevision"],
                "values": {"name": "Second"},
            },
        )
        assert no_op.json()["version"] == version
        stale = await client.patch(
            path,
            headers=case.member_headers,
            json={
                "expectedVersion": record["version"],
                "modelRevision": record["modelRevision"],
                "values": {"name": "Lost"},
            },
        )
        assert stale.status_code == HTTPStatus.CONFLICT
        archived = await client.post(
            path + "/archive",
            headers=case.member_headers,
            json={"expectedVersion": version, "modelRevision": record["modelRevision"]},
        )
        assert archived.status_code == HTTPStatus.OK, archived.text
        assert (await _query(client, case)).json()["total"] == 0
        restored = await client.post(
            path + "/restore",
            headers=case.member_headers,
            json={
                "expectedVersion": archived.json()["version"],
                "modelRevision": record["modelRevision"],
            },
        )
        assert restored.status_code == HTTPStatus.OK
        assert (await _query(client, case)).json()["total"] == 1

    run_http_scenario(scenario)


def test_group_role_inheritance_and_removal_use_existing_session() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, permit_test_user())
        bindings = await harness.container.get(AccessBindings)
        await bindings.set(
            case.admin_id,
            BindingChange(
                "group_role",
                case.group_id,
                case.role_id,
                await current_policy_revision(harness),
                enabled=True,
            ),
        )
        assert (await _query(client, case)).status_code == HTTPStatus.FORBIDDEN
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
        assert (await _query(client, case)).status_code == HTTPStatus.OK
        await bindings.set(
            case.admin_id,
            BindingChange(
                "group_member",
                case.group_id,
                case.member_id,
                await current_policy_revision(harness),
                enabled=False,
            ),
        )
        assert (await _query(client, case)).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_grants_override_denials_from_other_roles() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, permit_test_user())
        await assign_test_role(harness, case)
        assert (await _query(client, case)).status_code == HTTPStatus.OK
        catalogue = await harness.container.get(AccessCatalogue)
        deny = await catalogue.create(case.admin_id, "Role", {"name": "Restricted"})
        await permission_rules(
            harness, case, permit_test_user(scope="denied"), role=deny.id
        )
        bindings = await harness.container.get(AccessBindings)
        await bindings.set(
            case.admin_id,
            BindingChange(
                "group_role",
                case.group_id,
                deny.id,
                await current_policy_revision(harness),
                enabled=True,
            ),
        )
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
        assert (await _query(client, case)).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_field_redaction_and_query_oracles_are_denied() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "Visible", "secret": "never-expose-this"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED
        await permission_rules(
            harness,
            case,
            permit_test_user(),
            permit_test_user("update"),
            permit_test_user(scope="denied", field="secret"),
            permit_test_user(scope="denied", field="recordId"),
        )
        await assign_test_role(harness, case)
        response = await _query(client, case)
        assert response.status_code == HTTPStatus.OK
        assert "secret" not in response.json()["items"][0]["values"]
        assert "never-expose-this" not in response.text
        record_id = created.json()["id"]
        single = await client.get(
            f"/api/records/{BUSINESS}/{record_id}", headers=case.member_headers
        )
        assert single.status_code == HTTPStatus.OK
        assert "secret" not in single.json()["values"]
        assert single.json()["id"] == record_id
        assert "recordId" not in single.json()
        assert "recordId" not in response.json()["items"][0]
        assert (
            await _query(
                client,
                case,
                {"filters": [{"field": "recordId", "op": "eq", "value": record_id}]},
            )
        ).status_code == HTTPStatus.FORBIDDEN
        filters = [{"field": "secret", "op": "eq", "value": "probe"}]
        assert (
            await _query(client, case, {"filters": filters})
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await _query(client, case, {"sortField": "secret"})
        ).status_code == HTTPStatus.FORBIDDEN
        counted = await client.post(
            f"/api/records/{BUSINESS}/count",
            headers=case.member_headers,
            json={"filters": filters},
        )
        assert counted.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_denied_field_patch_does_not_save_allowed_fields_or_bump_version() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "Keep", "secret": "Locked"},
            },
        )
        record = created.json()
        await permission_rules(
            harness,
            case,
            permit_test_user(),
            permit_test_user("update"),
            permit_test_user("update", scope="denied", field="secret"),
        )
        await assign_test_role(harness, case)
        path = f"/api/records/{BUSINESS}/{record['id']}"
        response = await client.patch(
            path,
            headers=case.member_headers,
            json={
                "expectedVersion": record["version"],
                "modelRevision": record["modelRevision"],
                "values": {"name": "Changed", "secret": "No"},
            },
        )
        assert response.status_code == HTTPStatus.FORBIDDEN
        saved = await client.get(path, headers=case.admin_headers)
        assert saved.json()["values"] == record["values"]
        assert saved.json()["version"] == record["version"]

    run_http_scenario(scenario)


def test_policy_http_versions_validation_and_noop() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        path = f"/api/iam/roles/{case.role_id}/permissions"
        state = (await client.get(path)).json()
        rule = {"objectKey": BUSINESS, "action": "read", "scope": "all"}
        change = await client.put(
            path,
            headers=case.admin_headers,
            json={
                "expectedPolicyRevision": state["policyRevision"],
                "permissions": [rule],
            },
        )
        assert change.status_code == HTTPStatus.OK
        assert change.json()["changed"] is True
        revision = change.json()["policyRevision"]
        repeated = await client.put(
            path,
            headers=case.admin_headers,
            json={"expectedPolicyRevision": revision, "permissions": [rule]},
        )
        assert repeated.json() == {"policyRevision": revision, "changed": False}
        stale = await client.put(
            path,
            headers=case.admin_headers,
            json={"expectedPolicyRevision": state["policyRevision"], "permissions": []},
        )
        assert stale.status_code == HTTPStatus.CONFLICT
        for bad_rules in (
            [rule, rule],
            [{**rule, "scope": "own"}],
            [{**rule, "scope": "group"}],
            [{**rule, "objectKey": "User", "action": "update"}],
            [{**rule, "fieldKey": "unknown"}],
        ):
            response = await client.put(
                path,
                headers=case.admin_headers,
                json={"expectedPolicyRevision": revision, "permissions": bad_rules},
            )
            assert response.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, (
                response.text
            )
            assert (await client.get(path)).json()["policyRevision"] == revision

    run_http_scenario(scenario)


def test_binding_http_is_idempotent_and_checks_target_type() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        base = f"/api/iam/groups/{case.group_id}/members"
        state = (await client.get(base)).json()
        result = await client.put(
            base + f"/{case.member_id}",
            headers=case.admin_headers,
            json={"expectedPolicyRevision": state["policyRevision"], "enabled": True},
        )
        assert result.status_code == HTTPStatus.OK
        revision = result.json()["policyRevision"]
        repeated = await client.put(
            base + f"/{case.member_id}",
            headers=case.admin_headers,
            json={"expectedPolicyRevision": revision, "enabled": True},
        )
        assert repeated.json() == {"policyRevision": revision, "changed": False}
        wrong = await client.put(
            base + f"/{case.role_id}",
            headers=case.admin_headers,
            json={"expectedPolicyRevision": revision, "enabled": True},
        )
        assert wrong.status_code == HTTPStatus.NOT_FOUND
        assert (await client.get(base)).json()["targetIds"] == [str(case.member_id)]

    run_http_scenario(scenario)


def test_disabling_role_revokes_access_without_relogin() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, permit_test_user())
        await assign_test_role(harness, case)
        assert (await _query(client, case)).status_code == HTTPStatus.OK
        path = f"/api/iam/roles/{case.role_id}"
        role = (await client.get(path)).json()
        response = await client.put(
            path + "/disabled",
            headers=case.admin_headers,
            json={"expectedVersion": role["version"], "disabled": True},
        )
        assert response.status_code == HTTPStatus.OK
        assert (await _query(client, case)).status_code == HTTPStatus.FORBIDDEN
        response = await client.put(
            path + "/disabled",
            headers=case.admin_headers,
            json={"expectedVersion": response.json()["version"], "disabled": False},
        )
        assert response.status_code == HTTPStatus.OK
        assert (await _query(client, case)).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_live_policy_removal_and_system_api_cannot_be_bypassed() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, permit_test_user())
        await assign_test_role(harness, case)
        assert (await _query(client, case)).status_code == HTTPStatus.OK
        await permission_rules(harness, case)
        assert (await _query(client, case)).status_code == HTTPStatus.FORBIDDEN
        for key in ("User", "Group", "Role"):
            response = await client.post(
                f"/api/records/{key}/query", headers=case.admin_headers, json={}
            )
            assert response.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_field_acl_applies_to_count_filter_sort_before_pagination() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        for priority in (7, 2, 9, 3):
            response = await client.post(
                f"/api/records/{BUSINESS}",
                headers=case.admin_headers,
                json={
                    "modelRevision": case.model_revision,
                    "values": {"name": str(priority), "priority": priority},
                },
            )
            assert response.status_code == HTTPStatus.CREATED
        await permission_rules(harness, case, permit_test_user())
        await assign_test_role(harness, case)
        response = await _query(
            client,
            case,
            {
                "filters": [{"field": "priority", "op": "in", "value": [2, 3, 7]}],
                "limit": 1,
                "offset": 1,
                "sortField": "priority",
                "sortDirection": "desc",
            },
        )
        assert response.status_code == HTTPStatus.OK
        assert response.json()["total"] == EXPECTED_VISIBLE_RECORDS
        assert [item["values"]["priority"] for item in response.json()["items"]] == [3]

    run_http_scenario(scenario)


def test_csrf_origin_and_extra_actor_rejected_before_mutation() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness, case, permit_test_user(), permit_test_user("create")
        )
        await assign_test_role(harness, case)
        path = f"/api/records/{BUSINESS}"
        missing = {
            key: value
            for key, value in case.member_headers.items()
            if key != "X-CSRF-Token"
        }
        assert (
            await client.post(
                path,
                headers=missing,
                json={"modelRevision": case.model_revision, "values": {"name": "No"}},
            )
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(
                path,
                headers={**case.member_headers, "Origin": "https://evil.example"},
                json={"modelRevision": case.model_revision, "values": {"name": "No"}},
            )
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(
                path,
                headers=case.member_headers,
                json={
                    "actorId": str(case.admin_id),
                    "modelRevision": case.model_revision,
                    "values": {"name": "No"},
                },
            )
        ).status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        assert (await _query(client, case)).json()["total"] == 0

    run_http_scenario(scenario)


class DeliberateRollbackError(RuntimeError):
    """Failure after a successful nested policy mutation."""


def test_nested_policy_change_rolls_back_revision_and_rules_together() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        policies = await harness.container.get(RolePolicies)
        before = await policies.get(case.admin_id, case.role_id)
        uow = await harness.container.get(IUnitOfWork)

        async def outer() -> None:
            await policies.replace(
                case.admin_id, case.role_id, before.revision, (permit_test_user(),)
            )
            raise DeliberateRollbackError

        with pytest.raises(DeliberateRollbackError):
            await uow.execute(outer)
        after = await policies.get(case.admin_id, case.role_id)
        assert after == before

    run_http_scenario(scenario)


def test_concurrent_policy_writers_do_not_overwrite_stale_revision() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        policies = await harness.container.get(RolePolicies)
        revision = await current_policy_revision(harness)
        async with asyncio.timeout(10):
            results = await asyncio.gather(
                policies.replace(
                    case.admin_id, case.role_id, revision, (permit_test_user(),)
                ),
                policies.replace(
                    case.admin_id, case.role_id, revision, (permit_test_user("create"),)
                ),
                return_exceptions=True,
            )
        assert sum(isinstance(result, PolicyConflictError) for result in results) == 1
        assert sum(not isinstance(result, BaseException) for result in results) == 1
        assert await current_policy_revision(harness) == revision + 1

    run_http_scenario(scenario)


def test_group_schema_authoring_refusal_keeps_identity_and_security_binding(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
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
        catalogue = await harness.container.get(SystemCatalogue)
        base = next(item for item in catalogue.definitions() if item.key == "Group")
        document = json.loads(base.snapshot)
        document["fields"]["department"] = {"type": "short_text"}
        source = tmp_path / "group_extension"
        source.mkdir()
        (source / "Group.json").write_text(json.dumps(document), encoding="utf-8")
        with pytest.raises(DefinitionError, match="deployment migrations"):
            await (await harness.container.get(SchemaApplier)).apply(source)
        path = f"/api/iam/groups/{case.group_id}"
        group = (await client.get(path)).json()
        changed = await client.patch(
            path,
            headers=case.admin_headers,
            json={
                "expectedVersion": group["version"],
                "values": {"description": "Music"},
            },
        )
        assert changed.status_code == HTTPStatus.OK
        assert changed.json()["id"] == str(case.group_id)
        assert changed.json()["values"]["description"] == "Music"
        assert "department" not in changed.json()["values"]
        assert (
            await bindings.get(case.admin_id, "group_member", case.group_id)
        ).target_ids == (case.member_id,)
        assert await (await harness.container.get(IdentitySchema)).apply() is False

    run_http_scenario(scenario)


def test_binding_foreign_key_enforces_user_not_role_target() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            user, group, role = [
                await registry.get(connection, key) for key in ("User", "Group", "Role")
            ]
        tables = access_tables(
            record_table(user), record_table(group), record_table(role), objects_table
        )
        with pytest.raises(IntegrityError):
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    tables.group_members.insert().values(
                        source_id=case.group_id, target_id=case.role_id
                    )
                )
        async with harness.database.engine.connect() as connection:
            rows = (await connection.execute(select(tables.group_members))).all()
            assert rows == []

    run_http_scenario(scenario)


def test_disabled_group_removes_only_inherited_roles() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, permit_test_user())
        bindings = await harness.container.get(AccessBindings)
        await bindings.set(
            case.admin_id,
            BindingChange(
                "group_role",
                case.group_id,
                case.role_id,
                await current_policy_revision(harness),
                enabled=True,
            ),
        )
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
        assert (await _query(client, case)).status_code == HTTPStatus.OK
        path = f"/api/iam/groups/{case.group_id}"
        group = (await client.get(path)).json()
        result = await client.put(
            path + "/disabled",
            headers=case.admin_headers,
            json={"expectedVersion": group["version"], "disabled": True},
        )
        assert result.status_code == HTTPStatus.OK
        assert (await _query(client, case)).status_code == HTTPStatus.FORBIDDEN
        # Disabling a group must not suppress the same role granted directly.
        await assign_test_role(harness, case)
        assert (await _query(client, case)).status_code == HTTPStatus.OK

    run_http_scenario(scenario)


def test_administration_grants_are_current_and_independent_of_record_permissions() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("$admin.users", "read", "all"),
            Permission("$admin.users", "create", "all"),
        )
        await assign_test_role(harness, case)
        users = await client.get("/api/iam/users", headers=case.member_headers)
        assert users.status_code == HTTPStatus.OK, users.text
        searched = await client.get(
            "/api/iam/users",
            headers=case.member_headers,
            params={"search": "member@example.com"},
        )
        assert searched.status_code == HTTPStatus.OK, searched.text
        assert {item["id"] for item in searched.json()} == {str(case.member_id)}
        roles = await client.get("/api/iam/roles", headers=case.member_headers)
        assert roles.status_code == HTTPStatus.FORBIDDEN
        me = await client.get("/api/auth/me", headers=case.member_headers)
        assert "users.create" in me.json()["administrativePermissions"]
        assert "apiKeys.create" not in me.json()["administrativePermissions"]
        assert (await _query(client, case)).status_code == HTTPStatus.FORBIDDEN
        await permission_rules(
            harness, case, Permission("$admin.users", "read", "denied")
        )
        assert (
            await client.get("/api/iam/users", headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


@pytest.mark.parametrize("entity", ["roles", "groups"])
def test_read_only_administrator_cannot_mutate_role_catalogues(entity: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission("$admin.roles", "read", "all"))
        await assign_test_role(harness, case)
        path = f"/api/iam/{entity}"
        rows = await client.get(path, headers=case.member_headers)
        assert rows.status_code == HTTPStatus.OK
        record_id = case.role_id if entity == "roles" else case.group_id
        before = await client.get(f"{path}/{record_id}", headers=case.member_headers)
        version = before.json()["version"]
        denied = [
            await client.post(
                path, headers=case.member_headers, json={"values": {"name": "Denied"}}
            ),
            await client.patch(
                f"{path}/{record_id}",
                headers=case.member_headers,
                json={"expectedVersion": version, "values": {"name": "Denied"}},
            ),
            await client.put(
                f"{path}/{record_id}/disabled",
                headers=case.member_headers,
                json={"expectedVersion": version, "disabled": True},
            ),
        ]
        assert all(response.status_code == HTTPStatus.FORBIDDEN for response in denied)
        after = await client.get(f"{path}/{record_id}", headers=case.member_headers)
        assert after.json() == before.json()
        assert (
            await client.get(path, headers=case.member_headers)
        ).json() == rows.json()

    run_http_scenario(scenario)


def test_unchanged_obsolete_grants_remain_inert_and_can_be_removed() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        repository = await harness.container.get(IAccessRepository)
        uow = await harness.container.get(IUnitOfWork)
        obsolete = Permission("$admin.settings", "create", "all")

        # Simulate a role saved by the preceding release, before validation tightened.
        async def seed() -> None:
            await repository.replace_policy(case.role_id, (obsolete,))

        await uow.execute(seed)
        await assign_test_role(harness, case)
        await permission_rules(harness, case, obsolete, permit_test_user())
        profile = await client.get("/api/auth/me", headers=case.member_headers)
        assert "settings.create" not in profile.json()["administrativePermissions"]
        assert (await _query(client, case)).status_code == HTTPStatus.OK
        await permission_rules(harness, case, permit_test_user())
        with pytest.raises(AccessValidationError):
            await permission_rules(harness, case, obsolete, permit_test_user())

    run_http_scenario(scenario)
