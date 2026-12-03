"Deferred real PostgreSQL/HTTP checks; reuse the existing isolated schema harness."

from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from decimal import Decimal
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import inspect, select, update
from sqlalchemy.exc import IntegrityError

from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.data_cli import build_parser, run
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import (
    DefinitionError,
    ValueValidationError,
    VersionConflictError,
)
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import identity_table, objects_table, record_table
from mp_crm.records.writer import RecordWriter
from tests.test_identity_postgres import run_identity_scenario

ADDED_QUANTITY_DEFAULT = 2


if TYPE_CHECKING:
    from pathlib import Path
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ENTITY = "SchemaExample"


def business_definition() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": ENTITY,
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "quantity": {"type": "integer"},
        },
    }


def _fields(document: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", document["fields"])


async def _defer_owner_updates(harness: IdentityHarness) -> None:
    # A required relation places this kind of deferred trigger on its owner's table.
    async with harness.database.engine.begin() as connection:
        await connection.exec_driver_sql(
            "CREATE FUNCTION deferred_owner_check() RETURNS TRIGGER "
            "LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$"
        )
        await connection.exec_driver_sql(
            "CREATE CONSTRAINT TRIGGER required_owner AFTER UPDATE "
            'ON "record_SchemaExample" '
            "DEFERRABLE INITIALLY DEFERRED FOR EACH ROW "
            "EXECUTE FUNCTION deferred_owner_check()"
        )


async def apply_test_definitions(
    harness: IdentityHarness,
    document: dict[str, object],
    *,
    expected_revision: str | None = None,
    expected_source_digest: str | None = None,
    confirmed_field_ids: frozenset[UUID] = frozenset(),
) -> None:
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection,
            [parse_definition(document)],
            publication=PublicationOptions(
                expected_revision=expected_revision,
                expected_source_digest=expected_source_digest,
                confirmed_field_ids=confirmed_field_ids,
            ),
        )


async def _definition(harness: IdentityHarness) -> ObjectDefinition:
    registry = await harness.container.get(Registry)
    async with harness.database.engine.connect() as connection:
        return await registry.get(connection, ENTITY)


async def _preview(
    harness: IdentityHarness, document: dict[str, object]
) -> dict[str, object]:
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        return await applier.preview_definitions(
            connection, [parse_definition(document)]
        )


def test_extended_types_round_trip_through_postgres_and_reader() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        doc = business_definition()
        _fields(doc).update(
            {
                "amount": {
                    "type": "currency",
                    "config": {"currency": "RUB", "precision": 2},
                },
                "elapsed": {"type": "duration"},
                "status": {"type": "enum", "config": {"options": ["new", "done"]}},
                "tags": {"type": "multi_enum", "config": {"options": ["a", "b"]}},
                "website": {"type": "url"},
                "links": {"type": "multi_url"},
                "notes": {"type": "string_array"},
            }
        )
        await apply_test_definitions(harness, doc)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        record = await writer.create(
            ENTITY,
            {
                "name": "One",
                "amount": "12.50",
                "elapsed": 60,
                "status": "new",
                "tags": ["b", "a", "b"],
                "website": "HTTPS://EXAMPLE.COM",
                "links": ["https://example.com", "https://example.com"],
                "notes": ["", "x", "x"],
            },
        )
        loaded = await reader.get(ENTITY, record.id)
        assert loaded.values == record.values
        assert loaded.values["amount"] == Decimal("12.50")
        assert loaded.values["tags"] == ("b", "a")
        assert loaded.values["notes"] == ("", "x", "x")
        no_op = await writer.update(
            ENTITY, record.id, record.version, {"tags": ["b", "a", "b"]}
        )
        assert no_op.version == record.version
        matched = await reader.list(
            ENTITY, 10, 0, filters=[{"field": "tags", "op": "eq", "value": ["b", "a"]}]
        )
        assert [item.id for item in matched] == [record.id]
        with pytest.raises(ValueValidationError):
            await reader.list(ENTITY, 10, 0, sort_field="tags")
        table = record_table(await _definition(harness))
        async with harness.database.engine.connect() as connection:
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns(table.name)
            )
        types = {item["name"]: str(item["type"]) for item in columns}
        assert "ARRAY" in types["tags"]
        assert types["amount"] == "NUMERIC"

    run_identity_scenario(scenario)


@pytest.mark.parametrize(("mode", "default"), [("checkbox", False), ("switch", True)])
def test_nullable_boolean_transition_fills_only_nulls_atomically(
    *, mode: str, default: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        _fields(source).update(
            {"flag": {"type": "boolean"}, "other": {"type": "boolean"}}
        )
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        empty = await writer.create(ENTITY, {"name": "Empty", "quantity": 1})
        filled = await writer.create(
            ENTITY, {"name": "Filled", "quantity": 1, "flag": True, "other": False}
        )
        archived = await writer.create(ENTITY, {"name": "Archived", "quantity": 1})
        archived = await writer.archive(ENTITY, archived.id, archived.version)
        await _defer_owner_updates(harness)
        candidate = deepcopy(source)
        _fields(candidate).update(
            {
                "flag": {
                    "type": "boolean",
                    "config": {"displayMode": mode},
                    "defaultValue": default,
                },
                "other": {
                    "type": "boolean",
                    "config": {"displayMode": mode},
                    "defaultValue": not default,
                },
            }
        )
        invalid = deepcopy(candidate)
        _fields(invalid)["quantity"]["config"] = {"min": 5}
        with pytest.raises(DefinitionError):
            await apply_test_definitions(harness, invalid)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.connect() as connection:
            await applier.apply_definitions(connection, [parse_definition(candidate)])
            await connection.rollback()
        unchanged = await reader.get(ENTITY, empty.id)
        assert unchanged.values["flag"] is None
        assert unchanged.version == empty.version
        preview = await _preview(harness, candidate)
        changes = cast("list[dict[str, object]]", preview["changes"])
        assert changes[0]["backfillDefaults"] == ["flag", "other"]
        await apply_test_definitions(harness, candidate)
        current = await reader.get(ENTITY, empty.id)
        assert current.values["flag"] is default
        assert current.values["other"] is not default
        assert current.version == empty.version + 1
        preserved = await reader.get(ENTITY, filled.id)
        assert preserved.values["flag"] is True
        assert preserved.values["other"] is False
        assert preserved.version == filled.version
        definition = await _definition(harness)
        table = record_table(definition)
        async with harness.database.engine.connect() as connection:
            archived_values = (
                (
                    await connection.execute(
                        select(table).where(table.c.record_id == archived.id)
                    )
                )
                .mappings()
                .one()
            )
            version = await connection.scalar(
                select(identity_table.c.version).where(
                    identity_table.c.id == archived.id
                )
            )
        assert archived_values["flag"] is default
        assert version == archived.version + 1
        with pytest.raises(ValueValidationError):
            await writer.update(ENTITY, current.id, current.version, {"flag": None})
        _fields(candidate)["flag"]["defaultValue"] = not default
        await apply_test_definitions(harness, candidate)
        assert (await reader.get(ENTITY, current.id)).values["flag"] is default
        assert (await reader.get(ENTITY, current.id)).version == current.version

    run_identity_scenario(scenario)


def test_multiple_added_defaults_backfill_once_including_archived_records() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        old_definition = await _definition(harness)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        first = await writer.create(ENTITY, {"name": "Active"})
        second = await writer.create(ENTITY, {"name": "Archived"})
        second = await writer.archive(ENTITY, second.id, second.version)
        await _defer_owner_updates(harness)
        extended = deepcopy(source)
        _fields(extended).update(
            {
                "enabled": {
                    "type": "boolean",
                    "required": True,
                    "defaultValue": False,
                    "config": {"displayMode": "checkbox"},
                },
                "cost": {"type": "currency", "defaultValue": "0"},
                "labels": {"type": "string_array", "defaultValue": []},
            }
        )
        await apply_test_definitions(harness, extended)
        current = await reader.get(ENTITY, first.id)
        assert current.values["enabled"] is False
        assert current.values["cost"] == Decimal(0)
        assert current.values["labels"] == ()
        assert current.version == first.version + 1
        definition = await _definition(harness)
        assert definition.id == old_definition.id
        assert definition.field("name").id == old_definition.field("name").id
        async with harness.database.engine.connect() as connection:
            version = await connection.scalar(
                select(identity_table.c.version).where(identity_table.c.id == second.id)
            )
            table = record_table(definition)
            saved = (
                (
                    await connection.execute(
                        select(table).where(table.c.record_id == second.id)
                    )
                )
                .mappings()
                .one()
            )
        assert version == second.version + 1
        assert saved["enabled"] is False
        await apply_test_definitions(harness, extended)
        assert (await reader.get(ENTITY, first.id)).version == current.version

    run_identity_scenario(scenario)


def test_default_changes_apply_only_to_future_records() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        _fields(source)["quantity"]["defaultValue"] = 1
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        old = await writer.create(ENTITY, {"name": "Old"})
        changed = deepcopy(source)
        _fields(changed)["quantity"]["defaultValue"] = 2
        await apply_test_definitions(harness, changed)
        assert await reader.get(ENTITY, old.id) == old
        new = await writer.create(ENTITY, {"name": "New"})
        assert new.values["quantity"] == ADDED_QUANTITY_DEFAULT

    run_identity_scenario(scenario)


def test_required_change_preserves_old_null_and_rejects_explicit_clearing() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        row = await writer.create(ENTITY, {"name": "Nullable"})
        tightened = deepcopy(source)
        _fields(tightened)["quantity"].update(required=True, defaultValue=5)
        await apply_test_definitions(harness, tightened)
        assert await reader.get(ENTITY, row.id) == row
        updated = await writer.update(ENTITY, row.id, row.version, {"quantity": 0})
        await apply_test_definitions(harness, tightened)
        assert await reader.get(ENTITY, row.id) == updated
        with pytest.raises(ValueValidationError):
            await writer.update(ENTITY, row.id, updated.version, {"quantity": None})

    run_identity_scenario(scenario)


def test_incompatible_config_aborts_whole_schema_batch() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(ENTITY, {"name": "Unchanged", "quantity": 5})
        old = await _definition(harness)
        tightened = deepcopy(source)
        _fields(tightened)["quantity"]["config"] = {"min": 6}
        _fields(tightened)["newField"] = {"type": "short_text"}
        other = business_definition()
        other["key"] = "MustNotAppear"
        applier = await harness.container.get(SchemaApplier)
        with pytest.raises(DefinitionError):
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection, [parse_definition(other), parse_definition(tightened)]
                )
        assert (await _definition(harness)).snapshot == old.snapshot
        async with harness.database.engine.connect() as connection:
            tables = await connection.run_sync(
                lambda sync: inspect(sync).get_table_names()
            )
            registry_keys = list(
                (await connection.execute(select(objects_table.c.key))).scalars()
            )
            stored = await connection.scalar(
                select(identity_table.c.version).where(identity_table.c.id == row.id)
            )
        assert "record_MustNotAppear" not in tables
        assert "MustNotAppear" not in registry_keys
        assert stored == row.version

    run_identity_scenario(scenario)


def test_enum_option_removal_is_checked_against_saved_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        doc = business_definition()
        _fields(doc)["status"] = {
            "type": "enum",
            "config": {"options": ["new", "done"]},
        }
        await apply_test_definitions(harness, doc)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(ENTITY, {"name": "One", "status": "done"})
        row = await writer.archive(ENTITY, row.id, row.version)
        candidate = deepcopy(doc)
        _fields(candidate)["status"]["config"] = {"options": ["new"]}
        with pytest.raises(DefinitionError):
            await _preview(harness, candidate)
        with pytest.raises(DefinitionError):
            await apply_test_definitions(harness, candidate)
        assert (await _definition(harness)).field("status").config[
            "options"
        ] == parse_definition(doc).field("status").config["options"]

    run_identity_scenario(scenario)


def test_archive_retains_values_and_restore_recovers_same_field_id() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        row = await writer.create(ENTITY, {"name": "Kept", "quantity": 17})
        old = await _definition(harness)
        archived = deepcopy(source)
        _fields(archived)["quantity"]["archived"] = True
        await apply_test_definitions(harness, archived)
        loaded = await reader.get(ENTITY, row.id)
        assert "quantity" not in loaded.values
        assert loaded.version == row.version
        with pytest.raises(ValueValidationError):
            await writer.update(ENTITY, row.id, row.version, {"quantity": 0})
        with pytest.raises(ValueValidationError):
            await reader.count(
                ENTITY, filters=[{"field": "quantity", "op": "eq", "value": 17}]
            )
        table = record_table(await _definition(harness))
        async with harness.database.engine.connect() as connection:
            stored = await connection.scalar(
                select(table.c.quantity).where(table.c.record_id == row.id)
            )
        expected = 17
        assert stored == expected
        await apply_test_definitions(harness, source)
        assert await reader.get(ENTITY, row.id) == row
        assert (await _definition(harness)).field("quantity").id == old.field(
            "quantity"
        ).id

    run_identity_scenario(scenario)


def test_confirmed_archived_field_is_permanently_removed_from_storage() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        row = await writer.create(ENTITY, {"name": "Kept", "quantity": 17})

        archived_source = deepcopy(source)
        _fields(archived_source)["quantity"]["archived"] = True
        await apply_test_definitions(harness, archived_source)
        archived = await _definition(harness)
        field_id = archived.field("quantity").id

        deleted_source = deepcopy(archived_source)
        del _fields(deleted_source)["quantity"]
        await apply_test_definitions(
            harness,
            deleted_source,
            confirmed_field_ids=frozenset({field_id}),
        )
        current = await _definition(harness)
        assert {field.key for field in current.fields} == {
            field.key for field in archived.fields if field.id != field_id
        }
        assert (await reader.get(ENTITY, row.id)).values == {"name": "Kept"}
        async with harness.database.engine.connect() as connection:
            columns = await connection.run_sync(
                lambda sync: {
                    item["name"]
                    for item in inspect(sync).get_columns(record_table(current).name)
                }
            )
        assert "quantity" not in columns

    run_identity_scenario(scenario)


def test_restore_required_archived_field_preserves_historical_null() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        doc = business_definition()
        _fields(doc)["quantity"]["required"] = True
        await apply_test_definitions(harness, doc)
        archived = deepcopy(doc)
        _fields(archived)["quantity"]["archived"] = True
        await apply_test_definitions(harness, archived)
        writer = await harness.container.get(RecordWriter)
        await writer.create(ENTITY, {"name": "Created during archive"})
        await apply_test_definitions(harness, doc)
        assert not (await _definition(harness)).field("quantity").archived

    run_identity_scenario(scenario)


def test_unique_index_add_change_and_drop_never_drops_data() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        doc = business_definition()
        doc["indexes"] = [{"key": "quantityIndex", "fields": ["quantity"]}]
        await apply_test_definitions(harness, doc)
        writer = await harness.container.get(RecordWriter)
        one = await writer.create(ENTITY, {"name": "One", "quantity": 1})
        two = await writer.create(ENTITY, {"name": "Two", "quantity": 1})
        unique = deepcopy(doc)
        unique["indexes"] = [
            {"key": "quantityIndex", "fields": ["quantity"], "unique": True}
        ]
        with pytest.raises(DefinitionError):
            await apply_test_definitions(harness, unique)
        await writer.update(ENTITY, two.id, two.version, {"quantity": 2})
        await apply_test_definitions(harness, unique)
        with pytest.raises(IntegrityError):
            await writer.create(ENTITY, {"name": "Duplicate", "quantity": 1})
        without = deepcopy(doc)
        without["indexes"] = []
        await apply_test_definitions(harness, without)
        await writer.create(ENTITY, {"name": "Allowed now", "quantity": 1})
        reader = await harness.container.get(RecordReader)
        assert (await reader.get(ENTITY, one.id)).values["quantity"] == 1
        expected_count = 3
        assert await reader.count(ENTITY) == expected_count

    run_identity_scenario(scenario)


def test_data_and_source_fingerprints_reject_stale_apply() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        candidate = deepcopy(source)
        _fields(candidate)["note"] = {"type": "short_text"}
        plan = await _preview(harness, candidate)
        changed_source = deepcopy(candidate)
        _fields(changed_source)["extra"] = {"type": "integer"}
        with pytest.raises(VersionConflictError):
            await apply_test_definitions(
                harness,
                changed_source,
                expected_source_digest=str(plan["sourceDigest"]),
            )
        await apply_test_definitions(
            harness,
            candidate,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )
        with pytest.raises(VersionConflictError):
            await apply_test_definitions(
                harness, candidate, expected_revision=str(plan["baseRevision"])
            )
        assert not any(
            field.key == "extra" for field in (await _definition(harness)).fields
        )

    run_identity_scenario(scenario)


def test_preview_does_not_modify_tables_records_or_registry() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        doc = business_definition()
        await apply_test_definitions(harness, doc)
        before = await _definition(harness)
        candidate = deepcopy(doc)
        _fields(candidate)["newField"] = {
            "type": "integer",
            "required": True,
            "defaultValue": 0,
        }
        result = await _preview(harness, candidate)
        assert result["applied"] is False
        assert result["dataChecked"] is True
        after = await _definition(harness)
        assert after == before
        async with harness.database.engine.connect() as connection:
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns(record_table(after).name)
            )
        assert "newField" not in {column["name"] for column in columns}

    run_identity_scenario(scenario)


def test_native_checks_reject_invalid_data_without_relying_on_python() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        doc = business_definition()
        _fields(doc)["elapsed"] = {"type": "duration"}
        _fields(doc)["tags"] = {"type": "multi_enum", "config": {"options": ["a"]}}
        await apply_test_definitions(harness, doc)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(ENTITY, {"name": "One", "elapsed": 0, "tags": []})
        table = record_table(await _definition(harness))
        for values in ({"elapsed": -1}, {"tags": ["not_allowed"]}, {"tags": [None]}):
            with pytest.raises(IntegrityError):
                async with harness.database.engine.begin() as connection:
                    await connection.execute(
                        update(table)
                        .where(table.c.record_id == row.id)
                        .values(**values)
                    )
        reader = await harness.container.get(RecordReader)
        assert await reader.get(ENTITY, row.id) == row

    run_identity_scenario(scenario)


def test_configuration_and_values_survive_a_new_container() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        doc = business_definition()
        _fields(doc)["status"] = {
            "type": "enum",
            "config": {"options": ["new", "done"]},
            "defaultValue": "new",
        }
        await apply_test_definitions(harness, doc)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(ENTITY, {"name": "Saved"})
        before = await _definition(harness)
        other = create_container(harness.settings)
        try:
            reader = await other.get(RecordReader)
            assert await reader.get(ENTITY, row.id) == row
            registry = await other.get(Registry)
            async with harness.database.engine.connect() as connection:
                assert await registry.get(connection, ENTITY) == before
        finally:
            await other.close()

    run_identity_scenario(scenario)


def test_cli_plan_and_guarded_apply_use_the_same_applier(tmp_path: Path) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = tmp_path / "source"
        source.mkdir()
        path = source / (ENTITY + ".json")
        path.write_text(json.dumps(business_definition()), encoding="utf-8")
        parser = build_parser()
        plan = cast(
            "dict[str, object]",
            await run(
                parser.parse_args(["schema", "plan", str(source)]), harness.container
            ),
        )
        assert plan["applied"] is False
        arguments = parser.parse_args(
            [
                "schema",
                "apply",
                str(source),
                "--expected-revision",
                str(plan["baseRevision"]),
                "--expected-source-digest",
                str(plan["sourceDigest"]),
            ]
        )
        assert await run(arguments, harness.container) == {"applied": [ENTITY]}
        assert (await _definition(harness)).key == ENTITY

    run_identity_scenario(scenario)


def test_concurrent_schema_plans_do_not_overwrite_a_winning_revision() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        original = business_definition()
        await apply_test_definitions(harness, original)
        first, second = deepcopy(original), deepcopy(original)
        _fields(first)["first"] = {"type": "integer"}
        _fields(second)["second"] = {"type": "integer"}
        revision = str((await _preview(harness, first))["baseRevision"])
        outcomes = await asyncio.gather(
            apply_test_definitions(harness, first, expected_revision=revision),
            apply_test_definitions(harness, second, expected_revision=revision),
            return_exceptions=True,
        )
        assert sum(item is None for item in outcomes) == 1
        assert sum(isinstance(item, VersionConflictError) for item in outcomes) == 1
        keys = {field.key for field in (await _definition(harness)).fields}
        assert ("first" in keys) != ("second" in keys)

    run_identity_scenario(scenario)


def test_added_unique_default_is_preflighted_before_backfill() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        source = business_definition()
        await apply_test_definitions(harness, source)
        writer = await harness.container.get(RecordWriter)
        one = await writer.create(ENTITY, {"name": "One"})
        await writer.create(ENTITY, {"name": "Two"})
        candidate = deepcopy(source)
        _fields(candidate)["code"] = {"type": "short_text", "defaultValue": "duplicate"}
        candidate["indexes"] = [
            {"key": "codeUnique", "fields": ["code"], "unique": True}
        ]
        with pytest.raises(DefinitionError):
            await apply_test_definitions(harness, candidate)
        assert not any(
            field.key == "code" for field in (await _definition(harness)).fields
        )
        reader = await harness.container.get(RecordReader)
        assert await reader.get(ENTITY, one.id) == one

    run_identity_scenario(scenario)
