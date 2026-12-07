"One result write/version increment per affected record inside the source transaction."

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import UTC, datetime
from typing import TYPE_CHECKING

from sqlalchemy import column, select, update
from sqlalchemy import values as sql_values

from mp_crm.calculations.engine import MAX_RECORDS, CalculationEngine, EvaluationOptions
from mp_crm.calculations.errors import CalculationLimitError
from mp_crm.orm.calculations.expression_state import ExpressionStates
from mp_crm.orm.calculations.lookup_state import LookupStates
from mp_crm.orm.execution.observer import record_change
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.calculations.interpreter import Budget
    from mp_crm.orm.calculations.data_source import CalculationDataSource
    from mp_crm.records.models import RecordResult, ScalarValue
    from mp_crm.relations.models import RecordReference


@dataclass(frozen=True, slots=True)
class MaterializationPlan:
    objects: frozenset[str] = frozenset()
    preserve: frozenset[RecordReference] = frozenset()
    references: frozenset[RecordReference] | None = None
    fields: Mapping[RecordReference, frozenset[str] | None] | None = None
    force_fields: frozenset[tuple[str, str]] = frozenset()
    freeze_fields: frozenset[tuple[str, str]] = frozenset()
    new_expression_record: RecordReference | None = None


@dataclass(frozen=True, slots=True)
class MaterializedChange:
    before: RecordResult
    values: dict[str, ScalarValue]


async def materialize(
    source: CalculationDataSource,
    catalogue: CalculationCatalogue,
    plan: MaterializationPlan,
    *,
    budget: Budget | None = None,
) -> frozenset[RecordReference]:
    states = LookupStates(source.executor)
    expressions = ExpressionStates(source.executor)
    targets = await _targets(source, catalogue, plan)
    if targets:
        # Native mutations with no derived dependents need no calculation fence.
        # They still own the canonical identity lock. Take that same lock before
        # reading authoritative before/versions, rather than after evaluation.
        await lock_materialized_records(source, targets)
    copy_targets = frozenset(
        (reference, key)
        for reference in targets
        for object_key, key in catalogue.nodes
        if object_key == reference.object_key
        and (
            plan.fields is None
            or plan.fields.get(reference) is None
            or key in (plan.fields[reference] or ())
        )
    )
    options = EvaluationOptions(
        states.load,
        plan.force_fields,
        plan.freeze_fields,
        copy_targets,
        copy_targets,
        expression_state=expressions.load,
        expression_number=lambda reference, field, backfill: expressions.number(
            reference, field, backfill=backfill
        ),
        batch_roots=tuple(sorted(targets)),
        new_expression_record=plan.new_expression_record,
    )
    engine = CalculationEngine(catalogue, source, budget, options=options)
    if any(node.spec.mode != "sync" for node in catalogue.nodes.values()):
        await states.prime(frozenset(targets))
    expression_targets = frozenset(
        reference
        for reference, field in copy_targets
        if catalogue.nodes[(reference.object_key, field)].spec.template is not None
    )
    await expressions.prime(expression_targets)
    for object_key, field_key in sorted(plan.force_fields):
        template = catalogue.nodes[(object_key, field_key)].spec.template
        if template is not None and template.has_number:
            await expressions.reserve(
                catalogue.field(object_key, field_key),
                tuple(
                    sorted(
                        reference
                        for reference in expression_targets
                        if (reference, field_key) in copy_targets
                        and reference.object_key == object_key
                    )
                ),
            )
    writes = await _evaluate(engine, catalogue, targets, plan.fields)
    now = datetime.now(UTC)
    originals: dict[RecordReference, RecordResult] = {}
    while changed := {
        reference: change.before
        for reference, change in writes.items()
        if reference not in plan.preserve
        and reference not in originals
        and catalogue.dependents(reference.object_key, "updatedAt")
    }:
        # Derived values bump identity time once per operation. Evaluate their
        # audit dependents against that same eventual timestamp before any write.
        # The dirty set only grows; ordinary values and lookup states retain the
        # original transaction snapshot and the existing shared work budget.
        originals.update(changed)
        engine = CalculationEngine(
            catalogue,
            source,
            engine.budget,
            options=options,
            raw_roots=tuple(replace(row, updated_at=now) for row in originals.values()),
        )
        writes = await _evaluate(engine, catalogue, targets, plan.fields)
    for reference, before in originals.items():
        change = writes.get(reference)
        writes[reference] = MaterializedChange(
            before, {} if change is None else change.values
        )
    # Evaluation finishes before result writes; failure rolls back the source.
    await persist_materialized(source, catalogue, writes, plan.preserve, now=now)
    await states.save(engine.lookup_changes)
    await expressions.save(catalogue, engine.expression_changes)
    return frozenset(writes)


async def lock_materialized_records(
    source: CalculationDataSource, targets: Iterable[RecordReference]
) -> None:
    await source.executor.execute(
        select(identity_table.c.id)
        .where(identity_table.c.id.in_(row.record_id for row in targets))
        .order_by(identity_table.c.id)
        .with_for_update()
    )


async def _targets(
    source: CalculationDataSource,
    catalogue: CalculationCatalogue,
    plan: MaterializationPlan,
) -> set[RecordReference]:
    targets: set[RecordReference] = (
        set() if plan.references is None else set(plan.references)
    )
    if plan.references is None:
        for object_key in sorted(plan.objects):
            if any(key == object_key for key, _ in catalogue.nodes):
                targets.update(await source.records(object_key))
                _check_target_limit(targets)
    _check_target_limit(targets)
    return targets


def _check_target_limit(targets: set[RecordReference]) -> None:
    if len(targets) > MAX_RECORDS:
        message = "One synchronous rebuild exceeds 1000 candidate records"
        raise CalculationLimitError(message)


async def _evaluate(
    engine: CalculationEngine,
    catalogue: CalculationCatalogue,
    targets: set[RecordReference],
    affected: Mapping[RecordReference, frozenset[str] | None] | None,
) -> dict[RecordReference, MaterializedChange]:
    writes: dict[RecordReference, MaterializedChange] = {}
    ordered = tuple(sorted(targets))
    # Loading is batched; record() retains logical visit/budget ordering.
    await engine.prefetch(ordered)
    for reference in ordered:
        engine.begin_result()
        definition = catalogue.objects[reference.object_key]
        row = await engine.record(reference)
        if row is None:
            continue
        changes: dict[str, ScalarValue] = {}
        fields = None if affected is None else affected.get(reference)
        for field in definition.fields:
            if (reference.object_key, field.key) not in catalogue.nodes or (
                fields is not None and field.key not in fields
            ):
                continue
            value = await engine.value(reference, field.key)
            if not field.virtual and row.values.get(field.key) != value:
                changes[field.key] = value
        if changes:
            writes[reference] = MaterializedChange(row, changes)
    return writes


async def persist_materialized(
    source: CalculationDataSource,
    catalogue: CalculationCatalogue,
    writes: dict[RecordReference, MaterializedChange],
    preserve: frozenset[RecordReference],
    *,
    now: datetime | None = None,
) -> None:
    if not writes:
        return
    now = now or datetime.now(UTC)
    groups: dict[tuple[str, tuple[str, ...]], list[RecordReference]] = {}
    for reference, change in writes.items():
        if not change.values:
            continue
        groups.setdefault(
            (reference.object_key, tuple(sorted(change.values))), []
        ).append(reference)
    for (object_key, keys), references in groups.items():
        table = await source.table(catalogue.objects[object_key])
        rows = sql_values(
            column("record_id", table.c.record_id.type),
            *(column(key, table.c[key].type) for key in keys),
            name="calculated",
        ).data(
            [
                (reference.record_id, *(writes[reference].values[key] for key in keys))
                for reference in references
            ]
        )
        await source.executor.execute(
            update(table)
            .where(table.c.record_id == rows.c.record_id)
            .values({key: rows.c[key].cast(table.c[key].type) for key in keys})
        )
    bumped = [reference.record_id for reference in writes if reference not in preserve]
    if bumped:
        await source.executor.execute(
            update(identity_table)
            .where(identity_table.c.id.in_(bumped))
            .values(version=identity_table.c.version + 1, updated_at=now)
        )
    for reference, change in writes.items():
        before = change.before
        definition = catalogue.objects[reference.object_key]
        after = replace(
            before,
            values=before.values | change.values,
            version=before.version if reference in preserve else before.version + 1,
            updated_at=before.updated_at if reference in preserve else now,
        )
        record_change(
            source.executor, definition.id, before, after, reason="calculation"
        )
