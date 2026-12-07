"""Bounded field rebuild batches commit values, descendants and cursor together."""

from uuid import UUID

from sqlalchemy import and_, delete, func, or_, select

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.expression_state import template_revision
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.execution.context import current_context
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.models import JobBatchResult
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.deferred import (
    mark_pending,
    pending_calculations,
    rebuild_payload,
)
from mp_crm.orm.calculations.materializer import MaterializationPlan, materialize
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.live_updates import notify_records
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table
from mp_crm.relations.models import RecordReference

BATCH_SIZE = 100


class CalculationRebuild:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        registry: Registry,
        runtime: ICalculationRuntime,
    ) -> None:
        self._uow = uow
        self._registry = registry
        self._runtime = runtime

    async def prepare(self, object_key: str, field_key: str) -> dict[str, object]:
        catalogue = await self._runtime.catalogue()
        if (object_key, field_key) not in catalogue.nodes:
            message = "Select an active calculated field"
            raise CalculationError(message)
        return rebuild_payload(catalogue, object_key, field_key, force=True)

    async def track(self, object_key: str, field_key: str, job_id: UUID) -> None:
        catalogue = await self._runtime.catalogue()
        await self._uow.session.execute(
            delete(pending_calculations).where(
                pending_calculations.c.field_id
                == catalogue.field(object_key, field_key).id,
                pending_calculations.c.job_id.in_(
                    select(jobs.c.id).where(jobs.c.status.in_(("failed", "cancelled")))
                ),
            )
        )
        await mark_pending(
            self._uow.session,
            catalogue,
            object_key,
            field_key,
            job_id,
        )

        await notify_records(self._uow.session, {object_key: None}, relations={})

    @staticmethod
    def _check_revision(
        catalogue: CalculationCatalogue,
        object_key: str,
        field_key: str,
        payload: dict[str, object],
    ) -> bool:
        field_identity = payload.get("fieldIdentity")
        if field_identity is not None:
            node = catalogue.nodes.get((object_key, field_key))
            template = node.spec.template if node is not None else None
            if (
                template is None
                or str(catalogue.field(object_key, field_key).id) != field_identity
                or template_revision(template) != payload.get("templateRevision")
            ):
                message = "Expression changed; start a new rebuild"
                raise CalculationError(message)
        else:
            if (object_key, field_key) not in catalogue.nodes:
                message = "Select an active calculated field"
                raise CalculationError(message)
            expected = rebuild_payload(catalogue, object_key, field_key, force=True)
            if expected["revision"] != payload.get("revision"):
                message = "Calculation definition changed; start a new rebuild"
                raise CalculationError(message)
        return field_identity is not None

    async def batch(self, payload: dict[str, object]) -> JobBatchResult:
        object_key, field_key = payload.get("objectKey"), payload.get("fieldKey")
        cursor, processed = payload.get("cursor"), payload.get("processed")
        if (
            not isinstance(object_key, str)
            or not isinstance(field_key, str)
            or type(processed) is not int
        ):
            raise ExecutionValidationError
        catalogue = await self._runtime.catalogue()
        retype = self._check_revision(catalogue, object_key, field_key, payload)
        definition = catalogue.objects[object_key]
        statement = select(identity_table.c.id).where(
            identity_table.c.object_id == definition.id,
        )
        if not retype:
            statement = statement.where(identity_table.c.deleted_at.is_(None))
        if cursor is not None:
            if not isinstance(cursor, str):
                raise ExecutionValidationError
            statement = statement.where(identity_table.c.id > UUID(cursor))
        ids = tuple(
            (
                await self._uow.session.execute(
                    statement.order_by(identity_table.c.id).limit(BATCH_SIZE + 1)
                )
            ).scalars()
        )
        selected = ids[:BATCH_SIZE]
        source = CalculationDataSource(
            self._uow.session, catalogue, registry=self._registry
        )
        selected, changed = await _materialize_batch(
            source,
            catalogue,
            (object_key, field_key),
            selected,
            force=payload.get("force") is True,
        )
        affected = (
            tuple(
                item
                for item in selected
                if RecordReference(object_key, item) in changed
            )
            if catalogue.nodes[(object_key, field_key)].spec.template is not None
            else selected
        )
        references = frozenset(RecordReference(object_key, item) for item in affected)
        fields = {reference: frozenset({field_key}) for reference in references}
        # Descendants evaluate through the canonical owner, preserving lookup modes.
        if references:
            await self._runtime.changed(references, references, changed_fields=fields)
            await notify_records(
                self._uow.session,
                {object_key: [str(item) for item in affected]},
                relations={},
            )
        completed = processed + len(selected)
        total = payload.get("total")
        if total is None:
            # One estimate per scan, retained across checkpoints. Concurrent
            # membership changes may alter the eventual completed count.
            total = (
                int(
                    await self._uow.session.scalar(
                        select(func.count()).select_from(statement.subquery())
                    )
                    or 0
                )
                + processed
            )
        if type(total) is not int or total < 0:
            raise ExecutionValidationError
        total = max(total, completed)
        next_payload = payload | {
            "cursor": str(selected[-1]) if selected else cursor,
            "processed": completed,
            "total": total,
        }
        done = len(ids) <= len(selected)
        if done:
            current_created = (
                select(jobs.c.created_at)
                .where(jobs.c.id == current_context().causation_id)
                .scalar_subquery()
            )
            await self._uow.session.execute(
                delete(pending_calculations).where(
                    pending_calculations.c.field_id
                    == catalogue.field(object_key, field_key).id,
                    pending_calculations.c.job_id.in_(
                        select(jobs.c.id).where(
                            or_(
                                jobs.c.id == current_context().causation_id,
                                and_(
                                    jobs.c.created_at <= current_created,
                                    jobs.c.status.in_(("failed", "cancelled")),
                                ),
                            )
                        )
                    ),
                )
            )
        if done:
            await notify_records(self._uow.session, {object_key: None}, relations={})
        return JobBatchResult(
            next_payload,
            completed,
            completed if done else total,
            done,
        )


async def _materialize_batch(
    source: CalculationDataSource,
    catalogue: CalculationCatalogue,
    field: tuple[str, str],
    selected: tuple[UUID, ...],
    *,
    force: bool,
) -> tuple[tuple[UUID, ...], frozenset[RecordReference]]:
    object_key, field_key = field
    while True:
        references = frozenset(RecordReference(object_key, item) for item in selected)
        fields = {reference: frozenset({field_key}) for reference in references}
        try:
            # Shrinking an over-budget batch must also discard number allocations.
            async with source.executor.begin_nested():
                changed = await materialize(
                    source,
                    catalogue,
                    MaterializationPlan(
                        references=references,
                        fields=fields,
                        force_fields=frozenset({(object_key, field_key)})
                        if force
                        else frozenset(),
                    ),
                )
        except CalculationLimitError:
            if len(selected) <= 1:
                raise
            selected = selected[: len(selected) // 2]
        else:
            return selected, changed
