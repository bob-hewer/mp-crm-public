"Deferred PostgreSQL acceptance of materialization, schema transitions and rollback."

from __future__ import annotations

import asyncio
from copy import deepcopy
from datetime import UTC, datetime
from decimal import Decimal
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.bootstrap.container import create_container
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.options.sources import catalogs_from_definitions
from mp_crm.presentation.kanban_queries import KanbanQueries
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _fields(document: dict[str, object]) -> dict[str, object]:
    return cast("dict[str, object]", document["fields"])


async def apply_test_definitions(
    harness: IdentityHarness, documents: list[dict[str, object]]
) -> None:
    service = await harness.container.get(SchemaApplier)
    registry = await harness.container.get(Registry)
    async with harness.database.engine.begin() as connection:
        catalogs = catalogs_from_definitions(await registry.all(connection))
        await service.apply_definitions(
            connection,
            [parse_definition(item, option_catalogs=catalogs) for item in documents],
        )


async def _storage(harness: IdentityHarness, row: RecordResult) -> dict[str, object]:
    # Independent connection: successful service returns must already be committed.
    async with harness.database.engine.connect() as connection:
        definition = await (await harness.container.get(Registry)).get(
            connection, row.object_key
        )
        table = record_table(definition)
        result = (
            (await connection.execute(select(table).where(table.c.record_id == row.id)))
            .mappings()
            .one()
        )
        return dict(result)


async def set_test_project(
    harness: IdentityHarness,
    admin: UUID,
    item: RecordResult,
    project: RecordResult | None,
) -> RecordResult:
    reader = await harness.container.get(RecordReader)
    current = await reader.get("CalcItem", item.id)
    authorization = await harness.container.get(RecordAuthorization)
    uow = await harness.container.get(IUnitOfWork)

    async def resolve_revision() -> str:
        return (await authorization.resolve(admin, "CalcItem")).model_revision

    revision = await uow.execute(resolve_revision)
    service = await harness.container.get(AuthorizedRelations)
    result = await service.mutate(
        admin,
        RelationRequest(
            RelationAddress(
                "CalcItem",
                "project",
                RecordReference("CalcItem", item.id),
                reverse=False,
            ),
            current.version,
            revision,
            "set",
            None if project is None else RecordReference("CalcProject", project.id),
        ),
    )
    return result.anchor


def test_stored_and_virtual_calculations_use_native_storage() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        _fields(document)["virtualTotal"] = {
            "type": "decimal",
            "storage": "virtual",
            "formula": {"enabled": True, "expression": "total + 1"},
        }
        await apply_test_definitions(harness, [document])
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 3, "price": "2.50"}
        )
        assert row.version == 1
        assert row.values["total"] == Decimal("7.50")
        assert row.values["virtualTotal"] == Decimal("8.50")
        stored = await _storage(harness, row)
        assert stored["total"] == Decimal("7.50")
        assert stored["virtualTotal"] is None
        assert (await reader.get("CalcScalar", row.id)).values == row.values

    run_identity_scenario(scenario)


def test_formula_versions_keep_legacy_nulls_and_validate_strict_writes() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document({"enabled": True, "expression": "price + 5"})
        fields = _fields(document)
        fields["strictTotal"] = {
            "type": "decimal",
            "formula": {
                "enabled": True,
                "expression": {"source": "{{ price + 5 }}", "version": 2},
            },
        }
        fields["ratio"] = {
            "type": "decimal",
            "formula": {
                "enabled": True,
                "expression": {"source": "10 / quantity", "version": 2},
            },
        }
        await apply_test_definitions(harness, [document])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        quantity = 2
        row = await writer.create(
            "CalcScalar", {"name": "Versioned", "quantity": quantity}
        )
        assert row.values["total"] is None
        assert row.values["strictTotal"] == Decimal(5)
        assert row.values["ratio"] == Decimal(5)
        for divisor in (None, 0):
            with pytest.raises(CalculationError, match="Division by zero"):
                await writer.update(
                    "CalcScalar", row.id, row.version, {"quantity": divisor}
                )
        current = await reader.get("CalcScalar", row.id)
        assert current.version == row.version
        assert current.values["quantity"] == quantity
        assert current.values["ratio"] == Decimal(5)

    run_identity_scenario(scenario)


def test_publishing_and_restoring_a_formula_version_rebuilds_saved_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        legacy = scalar_document({"enabled": True, "expression": "quantity + 5"})
        current = scalar_document(
            {"enabled": True, "expression": {"source": "quantity + 5", "version": 2}}
        )
        await apply_test_definitions(harness, [legacy])
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        row = await writer.create("CalcScalar", {"name": "Versioned"})
        assert row.values["total"] is None

        await apply_test_definitions(harness, [current])
        upgraded = await reader.get("CalcScalar", row.id)
        assert upgraded.values["total"] == Decimal(5)
        assert upgraded.version == row.version + 1

        await apply_test_definitions(harness, [legacy])
        restored = await reader.get("CalcScalar", row.id)
        assert restored.values["total"] is None
        assert restored.version == upgraded.version + 1

    run_identity_scenario(scenario)


def test_local_recalculation_and_noop_increment_once() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        _fields(document)["doubleTotal"] = {
            "type": "decimal",
            "formula": {"enabled": True, "expression": "total * 2"},
        }
        await apply_test_definitions(harness, [document])
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 2, "price": "1.25"}
        )
        updated = await writer.update(
            "CalcScalar", row.id, row.version, {"quantity": 4}
        )
        assert updated.version == row.version + 1
        assert updated.values["total"] == Decimal("5.00")
        assert updated.values["doubleTotal"] == Decimal("10.00")
        same = await writer.update(
            "CalcScalar", row.id, updated.version, {"quantity": 4}
        )
        assert same.version == updated.version
        assert same.updated_at == updated.updated_at
        with pytest.raises(RecordError):
            await writer.update("CalcScalar", row.id, row.version, {"quantity": 4})

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    ("mode", "after_rename", "after_relink"),
    [
        ("copy_once", "First", "First"),
        ("copy_on_relation_change", "First", "Second"),
        ("sync", "Renamed", "Second"),
    ],
)
def test_expression_field_tags_follow_their_update_mode(
    mode: str, after_rename: str, after_relink: str
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        _fields(documents[1])["code"] = {
            "type": "expression",
            "config": {
                "tags": [
                    {
                        "id": "project",
                        "kind": "field",
                        "path": "project.name",
                        "mode": mode,
                    },
                    {"id": "dash", "kind": "text", "text": "-"},
                    {"id": "total", "kind": "formula", "expression": "amount * 2"},
                ]
            },
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        first = await writer.create("CalcProject", {"name": "First"})
        second = await writer.create("CalcProject", {"name": "Second"})
        row = await writer.create("CalcItem", {"name": "Item", "amount": "7.25"})
        await set_test_project(harness, admin.id, row, first)
        assert (await reader.get("CalcItem", row.id)).values["code"] == "First-14.5"

        updated = await reader.get("CalcProject", first.id)
        await writer.update(
            "CalcProject", first.id, updated.version, {"name": "Renamed"}
        )
        assert (await reader.get("CalcItem", row.id)).values[
            "code"
        ] == f"{after_rename}-14.5"
        await set_test_project(harness, admin.id, row, second)
        assert (await reader.get("CalcItem", row.id)).values[
            "code"
        ] == f"{after_relink}-14.5"

    run_identity_scenario(scenario)


def test_calculated_fields_cannot_be_supplied_to_record_commands() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        with pytest.raises(RecordError):
            await writer.create("CalcScalar", {"name": "Forged", "total": "900"})
        assert await reader.count("CalcScalar") == 0
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 1, "price": "2"}
        )
        with pytest.raises(RecordError):
            await writer.update(
                "CalcScalar", row.id, row.version, {"name": "Forbidden", "total": "900"}
            )
        assert (await reader.get("CalcScalar", row.id)).values["name"] == "A"

    run_identity_scenario(scenario)


def test_reparent_recalculates_both_parents_and_single_version_per_record() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        left = await writer.create("CalcProject", {"name": "Left"})
        right = await writer.create("CalcProject", {"name": "Right"})
        item = await writer.create(
            "CalcItem", {"name": "Item", "amount": "8.25", "status": "paid"}
        )
        item = await set_test_project(harness, admin.id, item, left)
        first = await reader.get("CalcProject", left.id)
        assert first.values["total"] == Decimal("8.25")
        assert first.version == left.version + 1
        await set_test_project(harness, admin.id, item, right)
        old, new = (
            await reader.get("CalcProject", left.id),
            await reader.get("CalcProject", right.id),
        )
        assert old.values["total"] == Decimal(0)
        assert new.values["total"] == Decimal("8.25")
        assert old.version == first.version + 1
        assert new.version == right.version + 1
        assert (await reader.get("CalcItem", item.id)).values["projectName"] == "Right"

    run_identity_scenario(scenario)


def test_expression_recalculates_after_membership_changes_two_rollups() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        _fields(documents[0])["weightedTotal"] = {
            "type": "expression",
            "config": {
                "source": "{{ [@all] + [@paid] }}",
                "tags": [
                    {"id": "all", "kind": "field", "path": "total", "mode": "sync"},
                    {
                        "id": "paid",
                        "kind": "field",
                        "path": "paidTotal",
                        "mode": "sync",
                    },
                ],
            },
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        left = await writer.create("CalcProject", {"name": "Left"})
        right = await writer.create("CalcProject", {"name": "Right"})
        paid = await writer.create(
            "CalcItem", {"name": "Paid", "amount": "8.25", "status": "paid"}
        )
        opened = await writer.create(
            "CalcItem", {"name": "Open", "amount": "1.5", "status": "open"}
        )
        await set_test_project(harness, admin.id, paid, left)
        await set_test_project(harness, admin.id, opened, left)
        assert (await reader.get("CalcProject", left.id)).values[
            "weightedTotal"
        ] == Decimal(18)

        await set_test_project(harness, admin.id, paid, right)
        after = await reader.get("CalcProject", left.id)
        assert (await _storage(harness, after))["weightedTotal"] == Decimal("1.5")
        assert (await reader.get("CalcProject", right.id)).values[
            "weightedTotal"
        ] == Decimal("16.5")

    run_identity_scenario(scenario)


def test_archive_restore_and_filtered_rollup_invalidate_related_outputs() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        project = await writer.create("CalcProject", {"name": "P"})
        item = await writer.create(
            "CalcItem", {"name": "I", "amount": "10", "status": "open"}
        )
        item = await set_test_project(harness, admin.id, item, project)
        assert (await reader.get("CalcProject", project.id)).values[
            "paidTotal"
        ] == Decimal(0)
        item = await writer.update(
            "CalcItem", item.id, item.version, {"status": "paid"}
        )
        assert (await reader.get("CalcProject", project.id)).values[
            "paidTotal"
        ] == Decimal(10)
        item = await writer.archive("CalcItem", item.id, item.version)
        empty = await reader.get("CalcProject", project.id)
        assert empty.values["total"] == Decimal(0)
        assert empty.values["count"] == 0
        await writer.restore("CalcItem", item.id, item.version)
        assert (await reader.get("CalcProject", project.id)).values["total"] == Decimal(
            10
        )

    run_identity_scenario(scenario)


def test_result_validation_error_rolls_back_source_values_and_versions() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document: dict[str, object] = {
            "formatVersion": 2,
            "key": "BoundedText",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "upperName": {
                    "type": "short_text",
                    "config": {"maxLength": 3},
                    "formula": {"enabled": True, "expression": "upper(name)"},
                },
            },
        }
        await apply_test_definitions(harness, [document])
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        original = await writer.create("BoundedText", {"name": "abc"})
        with pytest.raises(RecordError):
            await writer.update(
                "BoundedText", original.id, original.version, {"name": "too long"}
            )
        current = await reader.get("BoundedText", original.id)
        assert current == original
        assert (await _storage(harness, original))["upperName"] == "ABC"

    run_identity_scenario(scenario)


def test_outer_rollback_removes_sources_and_calculated_results() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        writer = await harness.container.get(RecordWriter)
        uow = await harness.container.get(IUnitOfWork)

        async def transaction() -> None:
            await writer.create(
                "CalcScalar", {"name": "A", "quantity": 2, "price": "3"}
            )
            await writer.create(
                "CalcScalar", {"name": "B", "quantity": 4, "price": "5"}
            )
            error_message = "Deliberate rollback"
            raise CalculationError(error_message)

        with pytest.raises(CalculationError):
            await uow.execute(transaction)
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, "CalcScalar"
            )
            assert (
                await connection.scalar(
                    select(func.count()).select_from(record_table(definition))
                )
                == 0
            )
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(identity_table)
                    .where(identity_table.c.object_id == definition.id)
                )
                == 0
            )

    run_identity_scenario(scenario)


def test_formula_publication_backfills_existing_data_and_reapply_is_noop() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        original = scalar_document()
        await apply_test_definitions(harness, [original])
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 2, "price": "5"}
        )
        enabled = scalar_document({"enabled": True, "expression": "quantity * price"})
        await apply_test_definitions(harness, [enabled])
        calculated = await reader.get("CalcScalar", row.id)
        assert calculated.values["total"] == Decimal(10)
        assert calculated.version == row.version + 1
        await apply_test_definitions(harness, [enabled])
        assert await reader.get("CalcScalar", row.id) == calculated
        async with harness.database.engine.connect() as connection:
            field = (
                await (await harness.container.get(Registry)).get(
                    connection, "CalcScalar"
                )
            ).field("total")
        assert field.editability == "api_only"
        assert field.effective_editability == "read_only"

    run_identity_scenario(scenario)


def test_virtual_to_ordinary_freezes_latest_value_and_restores_editability() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        enabled = scalar_document({"enabled": True, "expression": "quantity * price"})
        total = cast("dict[str, object]", _fields(enabled)["total"])
        total["storage"] = "virtual"
        await apply_test_definitions(harness, [enabled])
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 2, "price": "5"}
        )
        row = await writer.update("CalcScalar", row.id, row.version, {"quantity": 3})
        disabled = scalar_document({"enabled": False, "expression": "quantity * price"})
        await apply_test_definitions(harness, [disabled])
        frozen = await reader.get("CalcScalar", row.id)
        assert frozen.values["total"] == Decimal(15)
        assert (await _storage(harness, frozen))["total"] == Decimal(15)
        changed = await writer.update(
            "CalcScalar", row.id, frozen.version, {"total": "17"}
        )
        assert changed.values["total"] == Decimal(17)

    run_identity_scenario(scenario)


def test_stored_virtual_stored_preserves_field_id_and_native_type() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        document = scalar_document({"enabled": True, "expression": "quantity * price"})
        await apply_test_definitions(harness, [document])
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 2, "price": "3"}
        )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            original = (await registry.get(connection, "CalcScalar")).field("total")
        virtual = deepcopy(document)
        cast("dict[str, object]", _fields(virtual)["total"])["storage"] = "virtual"
        await apply_test_definitions(harness, [virtual])
        row = await writer.update("CalcScalar", row.id, row.version, {"quantity": 4})
        assert row.values["total"] == Decimal(12)
        assert (await _storage(harness, row))["total"] == Decimal(6)
        await apply_test_definitions(harness, [document])
        assert (await reader.get("CalcScalar", row.id)).values["total"] == Decimal(12)
        async with harness.database.engine.connect() as connection:
            final = (await registry.get(connection, "CalcScalar")).field("total")
        assert final.id == original.id
        assert final.value_type == original.value_type

    run_identity_scenario(scenario)


def test_virtual_lookup_can_change_result_type_before_materialization() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        project = await writer.create("CalcProject", {"name": "Project"})
        item = await writer.create(
            "CalcItem", {"name": "Item", "amount": "5", "status": "open"}
        )
        item = await set_test_project(harness, admin.id, item, project)
        assert (await reader.get("CalcItem", item.id)).values[
            "projectName"
        ] == "Project"

        changed = deepcopy(documents)
        item_source = next(
            document for document in changed if document["key"] == "CalcItem"
        )
        project_name = cast("dict[str, object]", _fields(item_source)["projectName"])
        project_name["config"] = {"calculation": {"path": "project.total"}}
        await apply_test_definitions(harness, changed)
        virtual = await reader.get("CalcItem", item.id)
        assert virtual.values["projectName"] == Decimal(5)

        project_name.pop("storage")
        await apply_test_definitions(harness, changed)
        materialized = await reader.get("CalcItem", item.id)
        assert materialized.values["projectName"] == Decimal(5)
        assert (await _storage(harness, materialized))["projectName"] == Decimal(5)

    run_identity_scenario(scenario)


def test_cycle_rejection_keeps_applied_snapshot_and_data() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        valid = scalar_document({"enabled": True, "expression": "quantity * price"})
        await apply_test_definitions(harness, [valid])
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 2, "price": "5"}
        )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            original = await registry.get(connection, "CalcScalar")
        bad = scalar_document({"enabled": True, "expression": "total + 1"})
        with pytest.raises(CalculationError):
            await apply_test_definitions(harness, [bad])
        assert await reader.get("CalcScalar", row.id) == row
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, "CalcScalar")
        assert definition.snapshot == original.snapshot

    run_identity_scenario(scenario)


def test_runtime_error_during_backfill_rolls_back_entire_schema_batch() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        ordinary = scalar_document()
        await apply_test_definitions(harness, [ordinary])
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        row = await writer.create(
            "CalcScalar", {"name": "A", "quantity": 1, "price": "5"}
        )
        bad = scalar_document({"enabled": True, "expression": "length(left(name, -1))"})
        _fields(bad)["extra"] = {"type": "short_text"}
        with pytest.raises(CalculationError):
            await apply_test_definitions(harness, [bad])
        assert await reader.get("CalcScalar", row.id) == row
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, "CalcScalar"
            )
        assert "extra" not in {field.key for field in definition.fields}

    run_identity_scenario(scenario)


def test_concurrent_sources_do_not_lose_aggregate_updates() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        writer, reader = (
            await harness.container.get(RecordWriter),
            await harness.container.get(RecordReader),
        )
        project = await writer.create("CalcProject", {"name": "P"})
        a = await writer.create(
            "CalcItem", {"name": "A", "amount": "1", "status": "paid"}
        )
        b = await writer.create(
            "CalcItem", {"name": "B", "amount": "2", "status": "paid"}
        )
        await set_test_project(harness, admin.id, a, project)
        await set_test_project(harness, admin.id, b, project)
        a, b = await reader.get("CalcItem", a.id), await reader.get("CalcItem", b.id)
        async with asyncio.timeout(10):
            await asyncio.gather(
                writer.update("CalcItem", a.id, a.version, {"amount": "10"}),
                writer.update("CalcItem", b.id, b.version, {"amount": "20"}),
            )
        assert (await reader.get("CalcProject", project.id)).values["total"] == Decimal(
            30
        )

    run_identity_scenario(scenario)


def test_restart_reads_inferred_lookup_and_virtual_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        project = await writer.create("CalcProject", {"name": "Restarted"})
        item = await writer.create(
            "CalcItem", {"name": "A", "amount": "1", "status": "paid"}
        )
        await set_test_project(harness, admin.id, item, project)
        other = create_container(harness.settings)
        try:
            reader = await other.get(RecordReader)
            assert (await reader.get("CalcItem", item.id)).values[
                "projectName"
            ] == "Restarted"
            assert (await reader.get("CalcProject", project.id)).values["names"] == (
                "A",
            )
        finally:
            await other.close()

    run_identity_scenario(scenario)


def test_stored_computed_filter_sort_and_count_share_materialized_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(
            harness,
            [scalar_document({"enabled": True, "expression": "quantity * price"})],
        )
        reader = await harness.container.get(RecordReader)
        writer = await harness.container.get(RecordWriter)
        low = await writer.create(
            "CalcScalar", {"name": "Low", "quantity": 2, "price": "3"}
        )
        high = await writer.create(
            "CalcScalar", {"name": "High", "quantity": 4, "price": "3"}
        )
        await writer.create("CalcScalar", {"name": "Empty"})
        filters: list[object] = [{"field": "total", "op": "gte", "value": "6"}]
        rows = await reader.list(
            "CalcScalar",
            1,
            0,
            filters=filters,
            sort_field="total",
            sort_direction="desc",
        )
        assert [row.id for row in rows] == [high.id]
        assert await reader.count("CalcScalar", filters=filters) == len([low, high])
        assert [
            row.id
            for row in await reader.list(
                "CalcScalar",
                1,
                1,
                filters=filters,
                sort_field="total",
                sort_direction="desc",
            )
        ] == [low.id]
        assert (
            await reader.count(
                "CalcScalar", filters=[{"field": "total", "op": "is_null"}]
            )
            == 1
        )

    run_identity_scenario(scenario)


def test_over_budget_publication_rejects_without_partial_materialization() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, [scalar_document()])
        now = datetime.now(UTC)
        async with harness.database.engine.begin() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, "CalcScalar"
            )
            ids = [uuid4() for _ in range(1001)]
            await connection.execute(
                identity_table.insert(),
                [
                    {
                        "id": ident,
                        "object_id": definition.id,
                        "version": 1,
                        "created_at": now,
                        "updated_at": now,
                        "deleted_at": None,
                    }
                    for ident in ids
                ],
            )
            await connection.execute(
                record_table(definition).insert(),
                [
                    {
                        "record_id": ident,
                        "name": "seed",
                        "quantity": 1,
                        "price": Decimal(1),
                        "total": None,
                    }
                    for ident in ids
                ],
            )
        with pytest.raises(CalculationLimitError):
            await apply_test_definitions(
                harness,
                [scalar_document({"enabled": True, "expression": "quantity * price"})],
            )
        async with harness.database.engine.connect() as connection:
            unchanged = await (await harness.container.get(Registry)).get(
                connection, "CalcScalar"
            )
            assert not unchanged.field("total").computed
            table = record_table(unchanged)
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(table)
                    .where(table.c.total.is_not(None))
                )
                == 0
            )

    run_identity_scenario(scenario)


def test_kanban_aggregate_uses_materialized_rollup_result() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        _fields(documents[0])["status"] = {
            "type": "enum",
            "config": {"options": ["open"]},
        }
        documents[0]["ui"] = {
            "recordViews": {
                "kanban": {
                    "enabled": True,
                    "statusField": "status",
                    "aggregate": {"operation": "sum", "field": "total"},
                }
            }
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        project = await writer.create(
            "CalcProject", {"name": "Project", "status": "open"}
        )
        for amount in ("10.50", "4.25"):
            item = await writer.create("CalcItem", {"name": "Item", "amount": amount})
            await set_test_project(harness, admin.id, item, project)
        queries = await harness.container.get(KanbanQueries)
        board = await queries.columns(admin.id, "CalcProject")
        columns = cast("list[dict[str, object]]", board["columns"])
        column = next(column for column in columns if column["optionKey"] == "open")
        aggregate = cast("dict[str, object]", column["aggregate"])
        assert aggregate["value"] == "14.75"

    run_identity_scenario(scenario)
