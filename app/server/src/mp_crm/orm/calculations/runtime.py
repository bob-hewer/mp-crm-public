"""Bind canonical calculation reads/rebuilds to the caller-owned SQLAlchemy session."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from sqlalchemy import select

from mp_crm.calculations.draft_source import DraftCalculationSource
from mp_crm.calculations.engine import MAX_RECORDS, CalculationEngine, EvaluationOptions
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.expression_state import template_revision
from mp_crm.calculations.interpreter import Budget
from mp_crm.calculations.preview import CalculationPreview
from mp_crm.core.execution.profiling import measured
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.deferred import defer_fields, pending_calculations
from mp_crm.orm.calculations.expression_state import ExpressionStates
from mp_crm.orm.calculations.invalidation import affected_outputs, invalidated_records
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.calculations.lookup_state import LookupStates
from mp_crm.orm.calculations.materializer import MaterializationPlan, materialize
from mp_crm.orm.calculations.task_deadlines import (
    refresh_task_deadlines,
    schedule_rows,
)
from mp_crm.orm.crm_task_roots import remember_root_schedules
from mp_crm.orm.live_updates import notify_records
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.records.storage import fields_table, objects_table
from mp_crm.records.task_dependency_graph import TaskScheduleSnapshot
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncSession

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.calculations.engine import Witness
    from mp_crm.calculations.expression_state import ExpressionState
    from mp_crm.core.execution.task_deadline_jobs import TaskDeadlineJobs
    from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
    from mp_crm.records.models import FieldDefinition, ObjectDefinition, RecordResult
    from mp_crm.records.registry import Registry
    from mp_crm.records.selection import RecordSelection
    from mp_crm.records.task_deadline import ScheduleOrigin
    from mp_crm.relations.replacements import RelationReplacement


class CalculationRuntime:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        registry: Registry,
        deadline_jobs: TaskDeadlineJobs | None = None,
    ) -> None:
        self._uow = uow
        self._registry = registry
        self._deadline_jobs = deadline_jobs

    def _budget(self, scope: str = "read") -> Budget:
        key = "mp_crm_calculation_budget_" + scope
        value = self._uow.session.info.get(key)
        if not isinstance(value, Budget):
            value = Budget()
            set_transaction_info(self._uow.session, key, value)
        return value

    async def lock(self) -> None:
        await lock_calculations(self._uow.session)

    async def catalogue(self) -> CalculationCatalogue:
        return await self._registry.catalogue(self._uow.session)

    async def pending(self, rows: Sequence[RecordResult]) -> tuple[RecordResult, ...]:
        if not rows:
            return ()
        catalogue = await self.catalogue()
        keys = {row.object_key for row in rows} & {key for key, _ in catalogue.nodes}
        if not keys:
            return tuple(rows)
        states = (
            await self._uow.session.execute(
                select(objects_table.c.key, fields_table.c.key.label("field_key"))
                .select_from(pending_calculations)
                .join(
                    objects_table,
                    objects_table.c.id == pending_calculations.c.object_id,
                )
                .join(
                    fields_table, fields_table.c.id == pending_calculations.c.field_id
                )
                .where(objects_table.c.key.in_(keys))
                .distinct()
            )
        ).mappings()
        pending: dict[str, set[str]] = {}
        for state in states:
            pending.setdefault(state["key"], set()).add(state["field_key"])
        rows = tuple(
            replace(
                row, pending_calculations=tuple(sorted(pending.get(row.object_key, ())))
            )
            for row in rows
        )
        return await _with_expression_previews(catalogue, self._uow.session, rows)

    @measured("calculation")
    async def read(
        self,
        rows: Sequence[RecordResult],
        *,
        raw_definition: ObjectDefinition | None = None,
        outputs: frozenset[str] | None = None,
    ) -> tuple[RecordResult, ...]:
        if not rows:
            return ()
        rows = await self.pending(rows)
        catalogue = await self.catalogue()
        if raw_definition is not None and (
            catalogue.objects.get(raw_definition.key) is not raw_definition
            or any(row.object_key != raw_definition.key for row in rows)
        ):
            message = "Raw calculation roots require the current applied definition"
            raise CalculationError(message)
        engine = CalculationEngine(
            catalogue,
            CalculationDataSource(
                self._uow.session, catalogue, registry=self._registry
            ),
            self._budget(),
            raw_roots=rows if raw_definition is not None else (),
            options=EvaluationOptions(
                lookup_state=LookupStates(self._uow.session).load,
                targets=frozenset(),
            ),
        )
        await engine.prefetch(
            tuple(
                dict.fromkeys(
                    RecordReference(row.object_key, row.id)
                    for row in rows
                    if any(
                        field.virtual
                        and (row.object_key, field.key) in catalogue.nodes
                        and (outputs is None or field.key in outputs)
                        for field in catalogue.objects[row.object_key].fields
                    )
                )
            )[:MAX_RECORDS]
        )
        result: list[RecordResult] = []
        for row in rows:
            engine.begin_result()
            values = dict(row.values)
            reference = RecordReference(row.object_key, row.id)
            for field in catalogue.objects[row.object_key].fields:
                if (
                    field.virtual
                    and (outputs is None or field.key in outputs)
                    and (row.object_key, field.key) in catalogue.nodes
                    and field.key not in row.pending_calculations
                ):
                    values[field.key] = await engine.value(reference, field.key)
            result.append(replace(row, values=values))
        return tuple(result)

    async def task_schedule_snapshot(
        self, task: UUID, *, lock: bool
    ) -> TaskScheduleSnapshot:
        source = CalculationDataSource(
            self._uow.session, await self.catalogue(), registry=self._registry
        )
        return TaskScheduleSnapshot(*await schedule_rows(source, (task,), lock=lock))

    async def changed(  # noqa: PLR0913 - mirrors the runtime mutation protocol.
        self,
        sources: frozenset[RecordReference],
        preserve: frozenset[RecordReference],
        *,
        changed_fields: Mapping[RecordReference, frozenset[str]] | None = None,
        schedule_origin: ScheduleOrigin | None = None,
        initial_empty_schedule: bool = False,
        new_record: RecordReference | None = None,
    ) -> None:
        catalogue = await self.catalogue()
        source = CalculationDataSource(
            self._uow.session, catalogue, registry=self._registry
        )
        task_changes = (
            {}
            if initial_empty_schedule
            else await refresh_task_deadlines(
                source,
                sources,
                preserve,
                changed_fields,
                self._deadline_jobs,
                schedule_origin,
            )
        )
        task_targets = frozenset(task_changes)
        remember_root_schedules(self._uow, task_targets)
        sources = sources | task_targets
        preserve = preserve | task_targets
        if task_changes and changed_fields is not None:
            changed_fields = {
                **changed_fields,
                **{
                    reference: fields | changed_fields.get(reference, frozenset())
                    for reference, fields in task_changes.items()
                },
            }
        # Unrelated domain mutations do not open calculation work. Keep this
        # object-level closure conservative for unknown/partial field scopes;
        # the existing record budget still applies whenever outputs may depend.
        if not affected_outputs(catalogue, sources, None):
            return
        budget = self._budget("mutation")
        try:
            affected = await invalidated_records(
                source, catalogue, sources, budget, changed_fields=changed_fields
            )
            async with self._uow.session.begin_nested():
                await materialize(
                    source,
                    catalogue,
                    MaterializationPlan(
                        preserve=preserve,
                        references=frozenset(affected),
                        fields=affected,
                        new_expression_record=new_record,
                    ),
                    budget=budget,
                )
        except CalculationLimitError:
            outputs = affected_outputs(catalogue, sources, changed_fields)
            if not outputs:
                raise
            if new_record is not None:
                await _initialize_expressions(catalogue, source, new_record)
            await defer_fields(self._uow.session, catalogue, outputs)
            await notify_records(
                self._uow.session, {key: None for key, _ in outputs}, relations={}
            )
            return
        # Virtual dependencies have no stored delta/version bump, but their
        # authorized read projections still need refreshing after commit.
        virtual: dict[str, list[str]] = {}
        for reference, fields in affected.items():
            if any(
                field.virtual
                and (reference.object_key, field.key) in catalogue.nodes
                and (fields is None or field.key in fields)
                for field in catalogue.objects[reference.object_key].fields
            ):
                virtual.setdefault(reference.object_key, []).append(
                    str(reference.record_id)
                )
        # This frame describes calculated values only. The transaction journal
        # separately publishes any real edge/lifecycle membership changes.
        await notify_records(self._uow.session, dict(virtual), relations={})

    async def preview(
        self,
        row: RecordResult,
        replacements: tuple[RelationReplacement, ...],
        related_drafts: tuple[RecordResult, ...] = (),
    ) -> CalculationPreview:
        catalogue = await self.catalogue()
        source = DraftCalculationSource(
            CalculationDataSource(
                self._uow.session, catalogue, registry=self._registry
            ),
            row,
            replacements,
            related_drafts,
        )
        # Temporary until the ORM can evaluate proposed rows and edges together.
        draft_refs = frozenset(
            RecordReference(draft.object_key, draft.id)
            for draft in (row, *related_drafts)
            if draft.draft_record_id is not None or draft.id.int == 0
        )
        stored_expression_state = ExpressionStates(self._uow.session).load

        async def expression_state(
            reference: RecordReference, field: FieldDefinition
        ) -> ExpressionState | None:
            if reference in draft_refs:
                return None
            return await stored_expression_state(reference, field)

        engine = CalculationEngine(
            catalogue,
            source,
            self._budget(),
            options=EvaluationOptions(
                lookup_state=LookupStates(self._uow.session).load,
                expression_state=expression_state,
                new_expression_record=RecordReference(row.object_key, row.id)
                if row.id.int == 0
                else None,
                copy_targets=frozenset(
                    (RecordReference(draft.object_key, draft.id), key)
                    for draft in (row, *related_drafts)
                    for object_key, key in catalogue.nodes
                    if object_key == draft.object_key
                ),
            ),
        )
        reference = RecordReference(row.object_key, row.id)
        fields = [
            field.key
            for field in catalogue.objects[row.object_key].fields
            if (row.object_key, field.key) in catalogue.nodes
        ]
        values = {key: await engine.value(reference, key) for key in fields}
        witnesses = {key: await engine.witnesses(reference, key) for key in fields}
        return CalculationPreview(values, witnesses)

    async def witnesses(self, row: RecordResult, field: str) -> frozenset[Witness]:
        catalogue = await self.catalogue()
        engine = CalculationEngine(
            catalogue,
            CalculationDataSource(
                self._uow.session, catalogue, registry=self._registry
            ),
            self._budget(),
            options=EvaluationOptions(
                lookup_state=LookupStates(self._uow.session).load,
                targets=frozenset(),
                expression_state=ExpressionStates(self._uow.session).load,
            ),
        )
        return await engine.witnesses(RecordReference(row.object_key, row.id), field)

    async def visible(
        self, reference: RecordReference, selection: RecordSelection
    ) -> bool:
        catalogue = await self.catalogue()
        return await CalculationDataSource(
            self._uow.session, catalogue, registry=self._registry
        ).visible(reference, selection)


async def _with_expression_previews(
    catalogue: CalculationCatalogue,
    session: AsyncSession,
    rows: tuple[RecordResult, ...],
) -> tuple[RecordResult, ...]:
    fields = {
        (owner, key)
        for (owner, key), node in catalogue.nodes.items()
        if node.spec.template is not None
    }
    candidates = frozenset(
        RecordReference(row.object_key, row.id)
        for row in rows
        if any((row.object_key, key) in fields for key in row.values)
    )
    if not candidates:
        return rows
    states = ExpressionStates(session)
    await states.prime(candidates)
    return tuple(
        [
            await _expression_preview_values(catalogue, states, row)
            if RecordReference(row.object_key, row.id) in candidates
            else row
            for row in rows
        ]
    )


async def _expression_preview_values(
    catalogue: CalculationCatalogue,
    expressions: ExpressionStates,
    row: RecordResult,
) -> RecordResult:
    reference = RecordReference(row.object_key, row.id)
    numbers: dict[str, str | None] = {}
    for field in catalogue.objects[row.object_key].fields:
        if field.key not in row.values:
            continue
        spec = field.calculation
        if (
            spec is None
            or spec.template is None
            or field.key in row.pending_calculations
        ):
            continue
        state = await expressions.load(reference, field)
        if state is not None and state.revision == template_revision(spec.template):
            numbers[field.key] = str(state.number) if state.number is not None else None
    return replace(row, expression_numbers=numbers)


async def _initialize_expressions(
    catalogue: CalculationCatalogue,
    source: CalculationDataSource,
    record: RecordReference,
) -> None:
    keys = frozenset(
        key
        for (object_key, key), node in catalogue.nodes.items()
        if object_key == record.object_key and node.spec.template is not None
    )
    if not keys:
        return
    await materialize(
        source,
        catalogue,
        MaterializationPlan(
            references=frozenset({record}),
            preserve=frozenset({record}),
            fields={record: keys},
            new_expression_record=record,
        ),
    )
