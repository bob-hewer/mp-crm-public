"""Focused coverage for historical empty values and actor-scoped field input."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import update

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.models import Permission
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import record_table
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    business_definition,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.test_schema_evolution_postgres import (
    ENTITY,
    apply_test_definitions,
)
from tests.test_schema_evolution_postgres import (
    business_definition as schema_definition,
)

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_required_create_only_fields_follow_rights_and_patch_intent() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        path = f"/api/records/{BUSINESS}"
        old = await client.post(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "Old"},
            },
        )
        assert old.status_code == HTTPStatus.CREATED, old.text
        document = business_definition()
        fields = cast("dict[str, dict[str, object]]", document["fields"])
        fields["secret"].update(required=True, editability="read_only_after_create")
        fields["priority"]["required"] = True
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document)])
        uow = await harness.container.get(IUnitOfWork)
        authorization = await harness.container.get(RecordAuthorization)

        async def revision() -> str:
            return (await authorization.resolve(case.admin_id, BUSINESS)).model_revision

        model = await uow.execute(revision)
        metadata = await client.get(
            f"/api/metadata/objects/{BUSINESS}", headers=case.admin_headers
        )
        assert metadata.status_code == HTTPStatus.OK, metadata.text
        schemas = metadata.json()["valuesSchemas"]
        assert "secret" in schemas["create"]["properties"]
        assert "secret" not in schemas["patch"]["properties"]
        changed = await client.patch(
            path + "/" + old.json()["id"],
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "expectedVersion": old.json()["version"],
                "values": {"name": "Changed"},
            },
        )
        assert changed.status_code == HTTPStatus.OK, changed.text
        assert changed.json()["values"]["secret"] is None
        denied = await client.patch(
            path + "/" + old.json()["id"],
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "expectedVersion": changed.json()["version"],
                "values": {"secret": "Too late"},
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        missing = await client.post(
            path,
            headers=case.admin_headers,
            json={"modelRevision": model, "values": {"name": "Missing"}},
        )
        assert missing.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, missing.text
        filled = await client.post(
            path,
            headers=case.admin_headers,
            json={
                "modelRevision": model,
                "values": {"name": "Filled", "secret": "Once"},
            },
        )
        assert filled.status_code == HTTPStatus.CREATED, filled.text
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "*", "all"),
            Permission(BUSINESS, "read", "denied", "secret"),
        )
        await assign_test_role(harness, case)
        hidden = await client.post(
            path,
            headers=case.member_headers,
            json={"modelRevision": model, "values": {"name": "Hidden field"}},
        )
        assert hidden.status_code == HTTPStatus.CREATED, hidden.text
        assert "secret" not in hidden.json()["values"]
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "*", "all"),
            Permission(BUSINESS, "update", "denied", "secret"),
        )
        readonly = await client.post(
            path,
            headers=case.member_headers,
            json={"modelRevision": model, "values": {"name": "Readonly field"}},
        )
        assert readonly.status_code == HTTPStatus.CREATED, readonly.text
        assert readonly.json()["values"]["secret"] is None

        fields["secret"]["editability"] = "editable"
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document)])
        restored = await client.patch(
            path + "/" + old.json()["id"],
            headers=case.admin_headers,
            json={
                "modelRevision": await uow.execute(revision),
                "expectedVersion": changed.json()["version"],
                "values": {"secret": "Now editable"},
            },
        )
        assert restored.status_code == HTTPStatus.OK, restored.text

    run_http_scenario(scenario)


def test_presence_migration_normalizes_legacy_values_and_fences_versions() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        doc = schema_definition()
        cast("dict[str, dict[str, object]]", doc["fields"])["tags"] = {
            "type": "string_array"
        }
        await apply_test_definitions(harness, doc)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(ENTITY, {"name": "Legacy"})
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, ENTITY)
        table = record_table(definition)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(table)
                .where(table.c.record_id == row.id)
                .values(name="", tags=None)
            )
            await connection.exec_driver_sql(
                'ALTER TABLE "' + table.name + '" ALTER COLUMN "name" SET NOT NULL'
            )
        await apply_test_definitions(harness, doc)
        reader = await harness.container.get(RecordReader)
        migrated = await reader.get(ENTITY, row.id)
        assert migrated.values["name"] is None
        assert migrated.values["tags"] == ()
        assert migrated.version == row.version + 1
        with pytest.raises(VersionConflictError):
            await writer.update(ENTITY, row.id, row.version, {"quantity": 1})
        await apply_test_definitions(harness, doc)
        assert await reader.get(ENTITY, row.id) == migrated

        fields = cast("dict[str, dict[str, object]]", doc["fields"])
        fields["later"] = {"type": "integer", "required": True}
        fields["newTags"] = {"type": "string_array"}
        await apply_test_definitions(harness, doc)
        extended = await reader.get(ENTITY, row.id)
        assert extended.values["later"] is None
        assert extended.values["newTags"] == ()

    run_identity_scenario(scenario)
