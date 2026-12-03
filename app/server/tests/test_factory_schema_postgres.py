"""Atomic factory upgrades and rollback retain existing records and user authoring."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import delete, inspect, select, update

from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.factory_schema import (
    factory_digest,
    factory_schema_table,
    load_factory_baseline,
    read_factory_digest,
)
from mp_crm.orm.presentation.tables import layouts
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from tests.test_identity_postgres import (
    IdentityHarness,
    password_value,
    run_identity_scenario,
)

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition

pytestmark = pytest.mark.integration
OBSOLETE_DEFAULT = 3


def factory(version: int) -> SystemCatalogue:
    definitions: list[ObjectDefinition] = []
    for item in system_catalogue().definitions():
        if item.key != "User":
            definitions.append(item)
            continue
        raw = cast("dict[str, object]", json.loads(item.snapshot))
        fields = cast("dict[str, object]", raw["fields"])
        fields["factoryCount"] = {
            "type": "integer",
            "defaultValue": 2 if version == 1 else 7,
            "config": {"min": 0, "max": 10 if version == 1 else 20},
        }
        if version == 1:
            fields["obsolete"] = {
                "type": "integer",
                "required": True,
                "defaultValue": 3,
                "config": {"min": 0, "max": 10},
            }
            cast("list[object]", raw["indexes"]).append(
                {"key": "obsoleteIndex", "fields": ["obsolete"]}
            )
        else:
            fields["newRequired"] = {
                "type": "integer",
                "required": True,
                "defaultValue": 9,
            }
            cast("list[object]", raw["indexes"]).append(
                {"key": "countIndex", "fields": ["factoryCount"]}
            )
        definitions.append(parse_definition(raw))
    return SystemCatalogue(definitions)


def test_upgrade_retirement_and_rollback_keep_data_custom_fields_layouts_and_ids() -> (  # noqa: PLR0915 - one transactional lifecycle.
    None
):
    async def scenario(case: IdentityHarness) -> None:  # noqa: PLR0915 - full lifecycle invariants.
        await case.bootstrap()
        registry = await case.container.get(Registry)
        first = SchemaApplier(case.database.engine, registry, factory(1))
        second = SchemaApplier(case.database.engine, registry, factory(2))
        async with case.database.engine.begin() as connection:
            await first.reconcile_factory_schema(connection)
            before = await registry.get(connection, "User")
            document = cast("dict[str, object]", json.loads(before.snapshot))
            cast("dict[str, object]", document["fields"])["customNote"] = {
                "type": "short_text"
            }
            await first.apply_definitions(connection, [parse_definition(document)])
            current = await registry.get(connection, "User")
            await connection.execute(
                update(record_table(current)).values(customNote="keep me")
            )
            await connection.execute(
                layouts.insert().values(
                    object_id=current.id,
                    kind="compact",
                    source_json=json.dumps({"fields": ["displayName", "customNote"]}),
                )
            )
            saved_layouts = list((await connection.execute(select(layouts))).mappings())
            old_id = current.field("obsolete").id
            custom_id = current.field("customNote").id
        async with case.database.engine.begin() as connection:
            result = await second.reconcile_factory_schema(connection)
            assert result.changed_objects == ("User",)
            assert {operation.kind for operation in result.operations} >= {
                "retire_field",
                "change_field",
                "add_field",
                "remove_index",
                "add_index",
            }
            after = await registry.get(connection, "User")
            assert after.field("obsolete").archived
            assert after.field("obsolete").id == old_id
            assert after.field("customNote").id == custom_id
            row = (
                (await connection.execute(select(record_table(after)))).mappings().one()
            )
            assert (
                row["obsolete"],
                row["factoryCount"],
                row["newRequired"],
                row["customNote"],
            ) == (3, 2, 9, "keep me")
            assert (
                list((await connection.execute(select(layouts))).mappings())
                == saved_layouts
            )
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns("record_User")
            )
            assert next(column for column in columns if column["name"] == "obsolete")[
                "nullable"
            ]
            indexes = await connection.run_sync(
                lambda sync: inspect(sync).get_indexes("record_User")
            )
            assert "ix_User_obsoleteIndex" not in {item["name"] for item in indexes}
            assert await read_factory_digest(connection) == factory_digest(
                factory(2).definitions()
            )
        async with case.database.engine.begin() as connection:
            repeated = await second.reconcile_factory_schema(connection)
            assert repeated.changed_objects == ()
            assert repeated.operations == ()
            assert repeated.baseline_action == "unchanged"
        async with case.database.engine.begin() as connection:
            rollback = await first.reconcile_factory_schema(connection, rollback=True)
            assert rollback.changed_objects == ("User",)
            restored = await registry.get(connection, "User")
            assert not restored.field("obsolete").archived
            assert restored.field("obsolete").id == old_id
            assert restored.field("newRequired").archived
            assert restored.field("customNote").id == custom_id
            row = (
                (await connection.execute(select(record_table(restored))))
                .mappings()
                .one()
            )
            assert row["obsolete"] == OBSOLETE_DEFAULT
            assert row["customNote"] == "keep me"
            assert (
                list((await connection.execute(select(layouts))).mappings())
                == saved_layouts
            )
        async with case.database.engine.begin() as connection:
            await second.reconcile_factory_schema(connection)
            again = await registry.get(connection, "User")
            assert not again.field("newRequired").archived
            assert again.field("newRequired").id == after.field("newRequired").id

    run_identity_scenario(scenario)


def test_failed_factory_preflight_and_caller_rollback_leave_no_receipt_or_ddl() -> None:
    async def scenario(case: IdentityHarness) -> None:
        await case.bootstrap()
        registry = await case.container.get(Registry)
        first = SchemaApplier(case.database.engine, registry, factory(1))
        async with case.database.engine.begin() as connection:
            await first.reconcile_factory_schema(connection)
            before = await load_factory_baseline(connection)
            current = await registry.get(connection, "User")
            await connection.execute(
                update(record_table(current)).values(factoryCount=8)
            )
        target_definitions = list(factory(2).definitions())
        user_index = next(
            index for index, item in enumerate(target_definitions) if item.key == "User"
        )
        raw = cast(
            "dict[str, object]", json.loads(target_definitions[user_index].snapshot)
        )
        cast("dict[str, dict[str, object]]", raw["fields"])["factoryCount"][
            "config"
        ] = {"max": 5}
        cast("dict[str, dict[str, object]]", raw["fields"])["factoryCount"][
            "defaultValue"
        ] = 2
        target_definitions[user_index] = parse_definition(raw)
        invalid = SchemaApplier(
            case.database.engine, registry, SystemCatalogue(target_definitions)
        )
        with pytest.raises(DefinitionError, match="Existing data"):
            async with case.database.engine.begin() as connection:
                await invalid.reconcile_factory_schema(connection)
        async with case.database.engine.connect() as connection:
            actual = await load_factory_baseline(connection)
            assert actual is not None
            assert before is not None
            assert actual.digest == before.digest
            current = await registry.get(connection, "User")
            assert "newRequired" not in {field.key for field in current.fields}
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns("record_User")
            )
            assert "newRequired" not in {item["name"] for item in columns}
        async with case.database.engine.connect() as connection:
            transaction = await connection.begin()
            await SchemaApplier(
                case.database.engine, registry, factory(2)
            ).reconcile_factory_schema(connection)
            await transaction.rollback()
        async with case.database.engine.connect() as connection:
            actual = await load_factory_baseline(connection)
            assert actual is not None
            assert before is not None
            assert actual.digest == before.digest
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns("record_User")
            )
            assert "newRequired" not in {item["name"] for item in columns}

    run_identity_scenario(scenario)


def test_legacy_adoption_is_compatible_and_invalid_receipt_fails_closed() -> None:
    async def scenario(case: IdentityHarness) -> None:
        registry = await case.container.get(Registry)
        applier = await case.container.get(SchemaApplier)
        async with case.database.engine.begin() as connection:
            await connection.execute(delete(factory_schema_table))
            adopted = await applier.reconcile_factory_schema(connection)
            assert adopted.baseline_action == "adopt"
            assert adopted.changed_objects == ()
            await connection.execute(
                update(factory_schema_table).values(snapshot_digest="0" * 64)
            )
        with pytest.raises(DefinitionError, match="receipt"):
            async with case.database.engine.begin() as connection:
                await applier.reconcile_factory_schema(connection)
        assert registry is not None

    run_identity_scenario(scenario)


def test_factory_restore_fills_only_nulls_and_fences_version() -> None:
    async def scenario(case: IdentityHarness) -> None:
        admin = await case.bootstrap()
        registry = await case.container.get(Registry)
        first = SchemaApplier(case.database.engine, registry, factory(1))
        second = SchemaApplier(case.database.engine, registry, factory(2))
        async with case.database.engine.begin() as connection:
            await first.reconcile_factory_schema(connection)
            user = await registry.get(connection, "User")
            await connection.execute(update(record_table(user)).values(obsolete=6))
            await second.reconcile_factory_schema(connection)
        users = await case.container.get(UserAdministration)
        created = await users.create(
            admin.id,
            email="new@example.com",
            display_name="New",
            password=password_value(),
        )
        async with case.database.engine.connect() as connection:
            user = await registry.get(connection, "User")
            table = record_table(user)
            assert (
                await connection.scalar(
                    select(table.c.obsolete).where(table.c.record_id == created.id)
                )
                is None
            )
            before_version = await connection.scalar(
                select(identity_table.c.version).where(
                    identity_table.c.id == created.id
                )
            )
            assert before_version is not None
            old_value = await connection.scalar(
                select(table.c.obsolete).where(table.c.record_id == admin.id)
            )
        without_default = list(factory(1).definitions())
        user_index = next(
            index for index, item in enumerate(without_default) if item.key == "User"
        )
        raw = cast(
            "dict[str, object]", json.loads(without_default[user_index].snapshot)
        )
        cast("dict[str, dict[str, object]]", raw["fields"])["obsolete"].pop(
            "defaultValue"
        )
        without_default[user_index] = parse_definition(raw)
        invalid = SchemaApplier(
            case.database.engine, registry, SystemCatalogue(without_default)
        )
        with pytest.raises(DefinitionError, match="Existing data"):
            async with case.database.engine.begin() as connection:
                await invalid.reconcile_factory_schema(connection, rollback=True)
        async with case.database.engine.begin() as connection:
            await first.reconcile_factory_schema(connection, rollback=True)
            restored = await registry.get(connection, "User")
            table = record_table(restored)
            assert (
                await connection.scalar(
                    select(table.c.obsolete).where(table.c.record_id == created.id)
                )
                == OBSOLETE_DEFAULT
            )
            assert (
                await connection.scalar(
                    select(table.c.obsolete).where(table.c.record_id == admin.id)
                )
                == old_value
            )
            after_version = await connection.scalar(
                select(identity_table.c.version).where(
                    identity_table.c.id == created.id
                )
            )
            assert after_version == before_version + 1
            expected_default = (
                next(item for item in factory(2).definitions() if item.key == "User")
                .field("factoryCount")
                .default
            )
            assert (
                await connection.scalar(
                    select(table.c.factoryCount).where(table.c.record_id == created.id)
                )
                == expected_default
            )

    run_identity_scenario(scenario)
