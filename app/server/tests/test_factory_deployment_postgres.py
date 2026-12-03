"""Atomic factory upgrades and reversible projections preserve physical data."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import select, text, update

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.orm.deployment import RELEASES, DeploymentSchema, storage_contract
from mp_crm.orm.deployment_state import CONTRACTS, STATE
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import objects_table, record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("pretty", [False, True])
def test_reinstall_accepts_restored_check_constraint_definitions(
    *, pretty: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        schema = await migrator(harness)
        await schema.migrate("1.5.0")
        admin = await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            before = await connection.run_sync(storage_contract)
            constraints = (
                await connection.execute(
                    text(
                        "SELECT c.relname, p.conname, "
                        "pg_get_constraintdef(p.oid, :pretty) "
                        "FROM pg_constraint p JOIN pg_class c ON c.oid=p.conrelid "
                        "JOIN pg_namespace n ON n.oid=c.relnamespace "
                        "WHERE n.nspname=current_schema() AND p.contype='c' "
                        "ORDER BY c.relname, p.conname"
                    ),
                    {"pretty": pretty},
                )
            ).all()
            assert constraints
            for name, constraint, definition in constraints:
                await connection.execute(
                    text(
                        f'ALTER TABLE "{name}" DROP CONSTRAINT "{constraint}", '
                        f'ADD CONSTRAINT "{constraint}" {definition}'
                    )
                )
            after = await connection.run_sync(storage_contract)
            assert after == before
        assert await schema.migrate("1.5.0") is False
        actual = await (await harness.container.get(RecordReader)).get("User", admin.id)
        assert actual.id == admin.id

    run_identity_scenario(scenario)


async def future_schema(
    harness: IdentityHarness, *, required: bool = False
) -> DeploymentSchema:
    catalogue = await harness.container.get(SystemCatalogue)
    definitions = list(catalogue.definitions())
    for offset, definition in enumerate(definitions):
        if definition.key == "User":
            document = cast("dict[str, object]", json.loads(definition.snapshot))
            fields = cast("dict[str, object]", document["fields"])
            fields["futureNote"] = {"type": "short_text", "required": required}
            definitions[offset] = parse_definition(document)
    registry = await harness.container.get(Registry)
    applier = SchemaApplier(
        harness.database.engine, registry, SystemCatalogue(definitions)
    )
    return DeploymentSchema(
        harness.database.engine,
        IdentitySchema(harness.database.engine, applier, registry),
        registry,
    )


async def add_user_extension(harness: IdentityHarness, key: str) -> None:
    registry = await harness.container.get(Registry)
    async with harness.database.engine.begin() as connection:
        current = await registry.get(connection, "User")
        document = cast("dict[str, object]", json.loads(current.snapshot))
        cast("dict[str, object]", document["fields"])[key] = {"type": "short_text"}
        await (await harness.container.get(SchemaApplier)).apply_definitions(
            connection, [parse_definition(document)]
        )


def test_upgrade_and_rollback_keep_new_data_and_custom_extensions() -> None:  # noqa: PLR0915 - one complete upgrade/rollback/re-upgrade lifecycle.
    async def scenario(harness: IdentityHarness) -> None:
        old = await migrator(harness)
        await old.migrate("1.5.0")
        admin = await harness.bootstrap()
        await add_user_extension(harness, "beforeCustom")
        future = await future_schema(harness)
        preview = await future.plan("1.6.0")
        assert "User" in preview.factory.changed_objects
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(select(STATE.c.version))
            ).scalar_one() == "1.5.0"
            installed = await (await harness.container.get(Registry)).get(
                connection, "User"
            )
            assert all(field.key != "futureNote" for field in installed.fields)
        await future.migrate("1.6.0")
        await add_user_extension(harness, "afterCustom")
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            upgraded = await registry.get(connection, "User")
            future_field = upgraded.field("futureNote")
            user_table = record_table(upgraded)
            await connection.execute(
                text("CREATE TABLE mp_future_service (value text)")
            )
            await connection.execute(
                text("INSERT INTO mp_future_service VALUES ('new version only')")
            )
            await connection.execute(
                update(user_table)
                .where(user_table.c.record_id == admin.id)
                .values(futureNote="created on newer version", afterCustom="keep me")
            )
            metadata_before = (await connection.execute(select(objects_table))).all()
        plan = await old.rollback("1.5.0", plan=True)
        assert plan.compatible
        assert plan.preserves_data
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(select(STATE.c.version))
            ).scalar_one() == "1.6.0"
            assert (
                await connection.execute(select(objects_table))
            ).all() == metadata_before
        await old.rollback("1.5.0")
        async with harness.database.engine.connect() as connection:
            rolled = await registry.get(connection, "User")
            assert rolled.field("futureNote").archived
            assert rolled.field("futureNote").id == future_field.id
            assert not rolled.field("beforeCustom").archived
            assert not rolled.field("afterCustom").archived
            values = (
                await connection.execute(
                    text(
                        'SELECT "futureNote", "afterCustom" FROM "record_User" '
                        "WHERE record_id=:id"
                    ),
                    {"id": admin.id},
                )
            ).one()
            assert tuple(values) == ("created on newer version", "keep me")
            assert (
                await connection.scalar(text("SELECT value FROM mp_future_service"))
                == "new version only"
            )
        old_view = await (await harness.container.get(RecordReader)).get(
            "User", admin.id
        )
        assert "futureNote" not in old_view.values
        assert old_view.values["afterCustom"] == "keep me"
        # Restart/reinstall on the old active release ignores newer historical entries.
        assert await old.migrate("1.5.0") is False
        assert (await old.rollback("1.5.0")).compatible
        await future.migrate("1.6.0")
        async with harness.database.engine.connect() as connection:
            restored = await registry.get(connection, "User")
            assert not restored.field("futureNote").archived
            assert restored.field("futureNote").id == future_field.id
            assert (
                await connection.scalar(
                    text('SELECT "futureNote" FROM "record_User" WHERE record_id=:id'),
                    {"id": admin.id},
                )
                == "created on newer version"
            )
            assert set(
                (await connection.execute(select(RELEASES.c.version))).scalars()
            ) == {"1.5.0", "1.6.0"}

    run_identity_scenario(scenario, timeout=90)


def test_factory_failure_rolls_back_service_repairs_and_release_stamp() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await (await migrator(harness)).migrate("1.5.0")
        await harness.bootstrap()
        async with harness.database.engine.begin() as connection:
            await connection.execute(text("DROP TABLE mp_field_editing"))
            before = await connection.run_sync(storage_contract)
        future = await future_schema(harness, required=True)
        for operation in (future.plan, future.migrate):
            with pytest.raises(RecordError):
                await operation("1.6.0")
            async with harness.database.engine.connect() as connection:
                assert await connection.run_sync(storage_contract) == before
                assert (
                    await connection.execute(select(STATE.c.version))
                ).scalar_one() == "1.5.0"
                assert set(
                    (await connection.execute(select(CONTRACTS.c.version))).scalars()
                ) == {"1.5.0"}

    run_identity_scenario(scenario, timeout=60)


def test_factory_contract_is_immutable_for_an_installed_release() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        old = await migrator(harness)
        await old.migrate("1.5.0")
        async with harness.database.engine.connect() as connection:
            before = await connection.run_sync(storage_contract)
            metadata = (await connection.execute(select(objects_table))).all()
        with pytest.raises(IdentitySchemaError, match="cannot replace"):
            await (await future_schema(harness)).migrate("1.5.0")
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(storage_contract) == before
            assert (await connection.execute(select(objects_table))).all() == metadata

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize("change", ["column", "check"])
def test_rollback_rejects_incompatible_service_storage_before_publication(
    change: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        old = await migrator(harness)
        await old.migrate("1.5.0")
        await (await future_schema(harness)).migrate("1.6.0")
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                text(
                    "ALTER TABLE auth_credential ADD COLUMN future_private text"
                    if change == "column"
                    else "ALTER TABLE access_role_permission "
                    "DROP CONSTRAINT ck_access_scope, "
                    "ADD CONSTRAINT ck_access_scope CHECK (scope IN ('all', 'denied'))"
                )
            )
            before = await connection.run_sync(storage_contract)
            metadata = (await connection.execute(select(objects_table))).all()
        with pytest.raises(IdentitySchemaError, match="service tables"):
            await old.rollback("1.5.0", plan=True)
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(storage_contract) == before
            assert (await connection.execute(select(objects_table))).all() == metadata
            assert (
                await connection.execute(select(STATE.c.version))
            ).scalar_one() == "1.6.0"
        with pytest.raises(IdentitySchemaError, match="no supported installed"):
            await old.rollback("1.4.4", plan=True)

    run_identity_scenario(scenario, timeout=60)
