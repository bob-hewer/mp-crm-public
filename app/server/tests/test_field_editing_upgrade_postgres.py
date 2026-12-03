"""Canonical schema upgrades ensure edit storage without republishing user data."""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import inspect, select, text
from sqlalchemy.engine import make_url
from sqlalchemy.schema import CreateSchema, DropSchema

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.config import Settings
from mp_crm.core.identity.user_profile_editor import UserProfileEditor
from mp_crm.orm.database import Database
from mp_crm.orm.field_editing import install_field_editing
from mp_crm.orm.presentation.tables import layouts
from mp_crm.records.definitions import parse_definition
from mp_crm.records.field_editing import EDIT_TOKENS, FieldAddress
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import fields_table, identity_table, objects_table
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import apply, create, layout
from tests.test_calculations_metadata import scalar_document
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import IdentityHarness, run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from sqlalchemy.ext.asyncio import AsyncConnection

pytestmark = pytest.mark.integration


@asynccontextmanager
async def empty_schema(parent: IdentityHarness) -> AsyncGenerator[IdentityHarness]:
    """Reuse the existing disposable owner, without its initial identity install."""
    namespace = "field_editing_upgrade_" + uuid4().hex
    async with parent.database.engine.begin() as connection:
        await connection.execute(CreateSchema(namespace))
    url = make_url(parent.settings.database_url.get_secret_value()).update_query_dict(
        {"options": f"-csearch_path={namespace}"}
    )
    settings = Settings.model_validate(
        {
            "env": "test",
            "database_url": url.render_as_string(hide_password=False),
            "file_storage_root": parent.settings.file_storage_root,
        }
    )
    container = create_container(settings)
    try:
        database = await container.get(Database)
        yield IdentityHarness(settings, container, database)
    finally:
        try:
            await container.close()
        finally:
            async with parent.database.engine.begin() as connection:
                await connection.execute(DropSchema(namespace, cascade=True))


async def table_oid(harness: IdentityHarness) -> int | None:
    async with harness.database.engine.connect() as connection:
        value: object = await connection.scalar(
            text("SELECT to_regclass('mp_field_editing')::oid::bigint")
        )
    assert value is None or isinstance(value, int)
    return value


async def remove_edit_storage(harness: IdentityHarness) -> None:
    # This historical fixture owns a unique schema; never the public/live schema.
    async with harness.database.engine.begin() as connection:
        namespace = await connection.scalar(text("SELECT current_schema()"))
        assert isinstance(namespace, str)
        assert namespace.startswith("identity_test_")
        await connection.execute(text("DROP TABLE mp_field_editing"))
    assert await table_oid(harness) is None


async def owner_rows(harness: IdentityHarness) -> list[list[dict[str, object]]]:
    async with harness.database.engine.connect() as connection:
        return [
            [dict(row) for row in (await connection.execute(select(table))).mappings()]
            for table in (objects_table, fields_table, identity_table, layouts)
        ]


def test_fresh_release_install_creates_edit_storage() -> None:
    async def scenario(parent: IdentityHarness) -> None:
        async with empty_schema(parent) as harness:
            assert await table_oid(harness) is None
            schema = await migrator(harness)
            assert await schema.migrate("1.4.0") is True
            installed = await table_oid(harness)
            assert installed is not None
            async with harness.database.engine.connect() as connection:
                columns = await connection.run_sync(
                    lambda sync: inspect(sync).get_columns("mp_field_editing")
                )
            assert {column["name"] for column in columns} == {
                "address",
                "object_key",
                "record_id",
                "field_key",
                "state",
            }
            assert await schema.migrate("1.4.0") is False
            assert await table_oid(harness) == installed

    run_identity_scenario(scenario)


@pytest.mark.parametrize("previous", ["1.3.0", "1.4.0"])
def test_existing_release_repairs_missing_storage_and_preserves_owners(
    previous: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply(harness, layouts=(layout(),))
        record = await create(harness, actor.id, "Survives edit-storage upgrade")
        schema = await migrator(harness)
        assert await schema.migrate(previous) is True
        before = await owner_rows(harness)
        await remove_edit_storage(harness)
        assert await schema.migrate("1.4.0") is (previous != "1.4.0")
        installed = await table_oid(harness)
        assert installed is not None
        assert await owner_rows(harness) == before

        # Exercise the actual begin/save gate that previously raised ProgrammingError.
        address = FieldAddress("User", actor.id, "displayName")
        editing = await harness.container.get(FieldEditing)
        token = str(uuid4())
        await editing.command(actor.id, uuid4(), address, token, "begin")
        snapshot = await editing.snapshot(actor.id, address)
        assert snapshot["editors"] != []
        assert await schema.migrate("1.4.0") is False
        assert await table_oid(harness) == installed
        assert await editing.snapshot(actor.id, address) == snapshot
        context = EDIT_TOKENS.set({address.key: token})
        try:
            writer = await harness.container.get(UserProfileEditor)
            saved = await writer.update(
                actor.id, actor.id, actor.version, {"displayName": "Editing restored"}
            )
        finally:
            EDIT_TOKENS.reset(context)
        assert saved.version == actor.version + 1
        assert saved.values["displayName"] == "Editing restored"
        assert (await editing.snapshot(actor.id, address))["editors"] == []
        assert record.values["name"] == "Survives edit-storage upgrade"

    run_identity_scenario(scenario)


def test_existing_system_field_upgrade_repairs_without_republication() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        before = await owner_rows(harness)
        await remove_edit_storage(harness)
        applier = await harness.container.get(SchemaApplier)
        assert await applier.upgrade_system_fields() == []
        installed = await table_oid(harness)
        assert installed is not None
        assert await applier.upgrade_system_fields() == []
        assert await table_oid(harness) == installed
        assert await owner_rows(harness) == before

    run_identity_scenario(scenario)


def test_fresh_generic_schema_supports_normal_record_editing() -> None:
    async def scenario(parent: IdentityHarness) -> None:
        async with empty_schema(parent) as harness:
            applier = await harness.container.get(SchemaApplier)
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection, [parse_definition(scalar_document())]
                )
            assert await table_oid(harness) is not None
            writer = await harness.container.get(RecordWriter)
            record = await writer.create("CalcScalar", {"name": "Before"})
            saved = await writer.update(
                record.object_key, record.id, record.version, {"name": "After"}
            )
            assert saved.version == record.version + 1
            assert saved.values["name"] == "After"

    run_identity_scenario(scenario)


def test_failed_release_migration_rolls_back_new_edit_storage(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        schema = await migrator(harness)
        assert await schema.migrate("1.3.0") is True
        before = await owner_rows(harness)
        await remove_edit_storage(harness)
        created_inside_transaction = False

        async def install_then_fail(connection: AsyncConnection) -> None:
            nonlocal created_inside_transaction
            await install_field_editing(connection)
            created_inside_transaction = (
                await connection.scalar(text("SELECT to_regclass('mp_field_editing')"))
                is not None
            )
            assert created_inside_transaction
            message = "Failure after real field-editing DDL"
            raise RuntimeError(message)

        monkeypatch.setattr(
            "mp_crm.records.schema.install_field_editing", install_then_fail
        )
        with pytest.raises(RuntimeError, match="Failure after real field-editing DDL"):
            await schema.migrate("1.4.0")
        assert created_inside_transaction
        assert await table_oid(harness) is None
        assert await owner_rows(harness) == before
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    text(
                        "SELECT count(*) FROM mp_deployment_release "
                        "WHERE version = '1.4.0'"
                    )
                )
                == 0
            )

    run_identity_scenario(scenario)
