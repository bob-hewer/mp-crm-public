"""Explicit common role and field-rule migration keep destructive access separate."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.system_roles import COMMON_ACTIONS, SystemRoles
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    BUSINESS,
    current_policy_revision,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_common_role_explicitly_grants_current_and_future_objects_without_delete() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        config = await harness.container.get(ConfigurationAdministration)
        bundle = cast(
            "dict[str, object]", (await config.export(case.admin_id))["bundle"]
        )
        dictionary = cast("dict[str, dict[str, object]]", bundle["translations"])
        locale = dictionary.setdefault("ru", {"common": {}, "entities": {}})
        cast("dict[str, str]", locale["common"])["ui.commonRoleName"] = "Default users"
        plan = await config.preview(case.admin_id, bundle)
        await config.publish(
            case.admin_id,
            bundle,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )
        roles = await harness.container.get(SystemRoles)
        role = await roles.ensure()
        assert role.values["name"] == "Default users"
        revision = await current_policy_revision(harness)
        assert (await roles.ensure()).id == role.id
        assert await current_policy_revision(harness) == revision
        before = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.member_headers
        )
        assert before.status_code == HTTPStatus.FORBIDDEN
        bindings = await harness.container.get(AccessBindings)
        await bindings.set(
            case.admin_id,
            BindingChange(
                "user_role",
                case.member_id,
                role.id,
                revision,
                enabled=True,
            ),
        )
        for key in (BUSINESS, "FutureCommon"):
            if key != BUSINESS:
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
                                        "name": {"type": "short_text", "required": True}
                                    },
                                }
                            )
                        ],
                    )
            metadata = await client.get(
                f"/api/metadata/objects/{key}", headers=case.member_headers
            )
            assert metadata.status_code == HTTPStatus.OK, metadata.text
            assert all(metadata.json()["actions"][action] for action in COMMON_ACTIONS)
            assert metadata.json()["actions"]["delete"] is False
            created = await client.post(
                f"/api/records/{key}",
                headers=case.member_headers,
                json={
                    "modelRevision": metadata.json()["modelRevision"],
                    "values": {"name": "New"},
                },
            )
            assert created.status_code == HTTPStatus.CREATED, created.text
            row = created.json()
            deleted = await client.post(
                f"/api/records/{key}/{row['id']}/delete",
                headers=case.member_headers,
                json={
                    "expectedVersion": row["version"],
                    "modelRevision": row["modelRevision"],
                },
            )
            assert deleted.status_code == HTTPStatus.FORBIDDEN
        updated = await client.patch(
            f"/api/iam/roles/{role.id}",
            headers=case.admin_headers,
            json={
                "expectedVersion": role.version,
                "values": {"name": "Renamed"},
            },
        )
        assert updated.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        disabled = await client.put(
            f"/api/iam/roles/{role.id}/disabled",
            headers=case.admin_headers,
            json={
                "expectedVersion": role.version,
                "disabled": True,
            },
        )
        assert disabled.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        policies = await client.get(
            f"/api/iam/roles/{role.id}/permissions", headers=case.admin_headers
        )
        assert policies.status_code == HTTPStatus.OK, policies.text
        assert any(
            rule["objectKey"] == "FutureCommon"
            for rule in policies.json()["permissions"]
        )

    run_http_scenario(scenario)
