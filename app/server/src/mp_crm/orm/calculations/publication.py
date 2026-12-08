"""Calculation publication hooks; all changes remain in the schema transaction."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, cast

from sqlalchemy import func, update

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.engine import CalculationEngine, EvaluationOptions
from mp_crm.calculations.errors import CalculationLimitError
from mp_crm.calculations.interpreter import Budget
from mp_crm.calculations.lookup_state import LookupState
from mp_crm.calculations.value_codec import output
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.deferred import defer_fields
from mp_crm.orm.calculations.lookup_state import LookupStates
from mp_crm.orm.calculations.materializer import MaterializationPlan, materialize
from mp_crm.records.storage import identity_table, record_table

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.models import ScalarValue
    from mp_crm.records.schema_plan import SchemaPlan
    from mp_crm.relations.models import RecordReference


type FrozenValues = dict[RecordReference, dict[str, ScalarValue]]


async def freeze_disabled_virtual(
    connection: AsyncConnection, plan: SchemaPlan
) -> FrozenValues:
    catalogue = CalculationCatalogue(plan.existing)
    source = CalculationDataSource(connection, catalogue)
    engine = CalculationEngine(catalogue, source)
    values: FrozenValues = {}
    for change in plan.changes:
        fields = tuple(
            item
            for item in change.updates
            if item.before.virtual and not item.after.computed
        )
        if not fields:
            continue
        for reference in await source.records(change.before.key):
            row_values: dict[str, ScalarValue] = {}
            for item in fields:
                value = await engine.value(reference, item.before.key)
                row_values[item.after.key] = output(item.after, value)
            values[reference] = row_values
    return values


async def stage_frozen_values(
    connection: AsyncConnection,
    plan: SchemaPlan,
    frozen: FrozenValues,
) -> frozenset[RecordReference]:
    # Reserved slots are not virtual field values. Populate them with the final
    # computed value before installing ordinary field checks/indexes. This is still
    # invisible until the schema transaction commits and is rolled back on failure.
    catalogue = CalculationCatalogue(plan.candidates)
    source = CalculationDataSource(connection, catalogue)
    changed: set[RecordReference] = set()
    for reference, values in frozen.items():
        row = await source.record(reference)
        if row is None or all(
            row.values.get(key) == value for key, value in values.items()
        ):
            continue
        table = record_table(catalogue.objects[reference.object_key])
        await connection.execute(
            update(table)
            .where(table.c.record_id == reference.record_id)
            .values(**values)
        )
        changed.add(reference)
    return frozenset(changed)


def _split_table_coloring(snapshot: str) -> tuple[str, str]:
    document = cast("dict[str, object]", json.loads(snapshot))
    coloring: object = None
    ui = document.get("ui")
    if is_string_object(ui):
        views = ui.get("recordViews")
        if is_string_object(views):
            table = views.get("table")
            if is_string_object(table):
                coloring = table.pop("coloring", None)
                # The editor writes enabled=true when adding the first rule.
                # An omitted table already has this default.
                if not table or (
                    set(table) == {"enabled"} and table["enabled"] is True
                ):
                    del views["table"]
            if not views:
                del ui["recordViews"]
        if not ui:
            del document["ui"]
    return json.dumps(document, sort_keys=True), json.dumps(coloring, sort_keys=True)


def _table_coloring_only(before: str, after: str) -> bool:
    old_source, old_coloring = _split_table_coloring(before)
    new_source, new_coloring = _split_table_coloring(after)
    return old_coloring != new_coloring and old_source == new_source


async def finish_calculations(
    connection: AsyncConnection,
    plan: SchemaPlan,
    frozen_changes: frozenset[RecordReference],
) -> None:
    changed_objects = frozenset(
        [item.key for item in plan.new]
        + [
            item.definition.key
            for item in plan.changes
            if item.before.snapshot != item.definition.snapshot
            and not _table_coloring_only(item.before.snapshot, item.definition.snapshot)
        ]
    )
    if not changed_objects and not frozen_changes:
        return
    catalogue = CalculationCatalogue(plan.candidates)
    source = CalculationDataSource(connection, catalogue)
    affected = catalogue.affected(
        changed_objects | {item.object_key for item in frozen_changes}
    )
    stored_fields = frozenset(
        address
        for address in catalogue.nodes
        if address[0] in affected and not catalogue.field(*address).virtual
    )
    expressions = frozenset(
        address
        for address in stored_fields
        if catalogue.nodes[address].spec.template is not None
    )
    objects = frozenset(object_key for object_key, _ in stored_fields - expressions)
    default_objects = frozenset(
        change.definition.key
        for change in plan.changes
        if any(
            field.has_default and field.default is not None
            for field in change.additions
        )
    )
    for reference in frozen_changes:
        if reference.object_key in default_objects:
            continue
        await connection.execute(
            update(identity_table)
            .where(identity_table.c.id == reference.record_id)
            .values(version=identity_table.c.version + 1, updated_at=func.now())
        )
    preserved = set(frozen_changes)
    frozen_fields = expressions | await _freeze_mode_changes(plan, catalogue, source)
    try:
        for object_key in sorted(objects & default_objects):
            preserved.update(await source.records(object_key))
        await materialize(
            source,
            catalogue,
            MaterializationPlan(
                objects, frozenset(preserved), freeze_fields=frozen_fields
            ),
            budget=Budget(),
        )
    except CalculationLimitError:
        await defer_fields(
            connection,
            catalogue,
            stored_fields - frozen_fields,
        )


async def _freeze_mode_changes(
    plan: SchemaPlan, catalogue: CalculationCatalogue, source: CalculationDataSource
) -> frozenset[tuple[str, str]]:
    frozen_fields = frozenset(
        (change.definition.key, item.after.key)
        for change in plan.changes
        for item in change.updates
        if item.before.calculation is not None
        and item.after.calculation is not None
        and item.before.calculation.kind == item.after.calculation.kind == "lookup"
        and item.before.calculation.mode != item.after.calculation.mode
    )
    states = LookupStates(source.executor)
    for object_key, field_key in frozen_fields:
        node = catalogue.nodes.get((object_key, field_key))
        if node is None or node.spec.mode == "sync" or node.path is None:
            continue
        async for references in source.pages(object_key):
            engine = CalculationEngine(
                catalogue,
                source,
                options=EvaluationOptions(
                    copy_targets=frozenset(
                        (reference, field_key) for reference in references
                    )
                ),
            )
            for reference in references:
                # A mode switch freezes the current value, including null.
                await engine.value(reference, field_key)
            await states.save(
                {
                    key: LookupState(
                        value.mode, value.path, value.fingerprint, copied=True
                    )
                    for key, value in engine.lookup_changes.items()
                }
            )
    return frozen_fields
