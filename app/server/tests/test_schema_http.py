"""Deferred metadata projection, administrative preflight and HTTP type regressions."""

from __future__ import annotations

from copy import deepcopy
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    business_definition,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def apply_test_definitions(
    harness: IdentityHarness, source: dict[str, object]
) -> None:
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(connection, [parse_definition(source)])


def test_schema_preview_is_admin_only_and_never_activates_candidate() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        candidate = business_definition()
        cast("dict[str, object]", candidate["fields"])["added"] = {
            "type": "integer",
            "defaultValue": 0,
        }
        path = "/api/admin/schema"
        assert (
            await client.get(path + "/objects", headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.get(path + f"/objects/{BUSINESS}", headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(
                path + "/plan",
                headers=case.member_headers,
                json={"definitions": [candidate]},
            )
        ).status_code == HTTPStatus.FORBIDDEN
        assert (
            await client.post(path + "/plan", json={"definitions": [candidate]})
        ).status_code == HTTPStatus.FORBIDDEN
        response = await client.post(
            path + "/plan",
            headers=case.admin_headers,
            json={"definitions": [candidate]},
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["applied"] is False
        assert response.json()["dataChecked"] is True
        source = await client.get(path + f"/objects/{BUSINESS}")
        assert "added" not in source.json()["definition"]["fields"]
        assert (
            await client.post(
                path + "/apply",
                headers=case.admin_headers,
                json={"definitions": [candidate]},
            )
        ).status_code == HTTPStatus.NOT_FOUND

    run_http_scenario(scenario)


def test_effective_schema_does_not_reveal_hidden_config_defaults_or_hashes() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = business_definition()
        fields = cast("dict[str, dict[str, object]]", source["fields"])
        fields["secret"].update(defaultValue="hidden-value-A", config={"maxLength": 40})
        fields["publicChoice"] = {
            "type": "enum",
            "config": {"options": ["open", "closed"]},
        }
        await apply_test_definitions(harness, source)
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        path = f"/api/metadata/objects/{BUSINESS}"
        first = await client.get(path, headers=case.member_headers)
        assert first.status_code == HTTPStatus.OK, first.text
        assert "hidden-value-A" not in first.text
        assert '"secret"' not in first.text
        for schema in first.json()["valuesSchemas"].values():
            assert "secret" not in schema["properties"]
        candidate = deepcopy(source)
        cast("dict[str, dict[str, object]]", candidate["fields"])["secret"][
            "defaultValue"
        ] = "hidden-value-B"
        await apply_test_definitions(harness, candidate)
        second = await client.get(path, headers=case.member_headers)
        assert second.status_code == HTTPStatus.OK
        assert second.json()["schemaRevision"] == first.json()["schemaRevision"]
        assert "hidden-value-B" not in second.text

    run_http_scenario(scenario)


def test_http_metadata_and_writer_agree_on_api_only_read_only_and_arrays() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = business_definition()
        cast("dict[str, object]", source["fields"]).update(
            {
                "externalCode": {"type": "short_text", "editability": "api_only"},
                "lockedCode": {"type": "short_text", "editability": "read_only"},
                "labels": {"type": "multi_enum", "config": {"options": ["a", "b"]}},
            }
        )
        await apply_test_definitions(harness, source)
        metadata = await client.get(f"/api/metadata/objects/{BUSINESS}")
        assert metadata.status_code == HTTPStatus.OK
        fields = {field["key"]: field for field in metadata.json()["fields"]}
        assert fields["externalCode"]["writable"] is True
        assert fields["externalCode"]["uiEditable"] is False
        assert fields["lockedCode"]["writable"] is False
        assert fields["labels"]["sortable"] is False
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": metadata.json()["modelRevision"],
                "values": {
                    "name": "One",
                    "externalCode": "code",
                    "labels": ["b", "a", "b"],
                },
            },
        )
        assert created.status_code == HTTPStatus.CREATED, created.text
        record = created.json()
        assert record["values"]["labels"] == ["b", "a"]
        forbidden = await client.patch(
            f"/api/records/{BUSINESS}/{record['id']}",
            headers=case.admin_headers,
            json={
                "expectedVersion": record["version"],
                "modelRevision": record["modelRevision"],
                "values": {"lockedCode": "no"},
            },
        )
        assert forbidden.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        # Mode is not permission: an API-only field remains protected by role ACL.
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        await assign_test_role(harness, case)
        forbidden = await client.patch(
            f"/api/records/{BUSINESS}/{record['id']}",
            headers=case.member_headers,
            json={
                "expectedVersion": record["version"],
                "modelRevision": record["modelRevision"],
                "values": {"externalCode": "no"},
            },
        )
        assert forbidden.status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)


def test_archived_field_disappears_from_http_values_and_all_value_schemas() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        created = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "One", "secret": "keep"},
            },
        )
        assert created.status_code == HTTPStatus.CREATED
        candidate = business_definition()
        cast("dict[str, dict[str, object]]", candidate["fields"])["secret"][
            "archived"
        ] = True
        await apply_test_definitions(harness, candidate)
        metadata = await client.get(f"/api/metadata/objects/{BUSINESS}")
        assert metadata.status_code == HTTPStatus.OK
        assert '"secret"' not in metadata.text
        response = await client.get(f"/api/records/{BUSINESS}/{created.json()['id']}")
        assert response.status_code == HTTPStatus.OK
        assert "secret" not in response.json()["values"]

    run_http_scenario(scenario)
