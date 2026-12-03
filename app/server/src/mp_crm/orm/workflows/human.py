from uuid import UUID, uuid4

from pydantic import JsonValue
from sqlalchemy import RowMapping, and_, func, insert, or_, select, update
from sqlalchemy.dialects.postgresql import JSONB

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.execution.errors import ExecutionHistoryExpiredError
from mp_crm.core.execution.json_codec import canonical_json, json_object
from mp_crm.core.workflows.human_models import HumanSpec, HumanTask
from mp_crm.orm.record_selection import selection_predicate
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.tables import human_tasks, runs, wait_sources
from mp_crm.records.errors import fail_conflict, fail_not_found
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.task_completion import PENDING_WORKFLOW_TASK_STATES


def _task(row: RowMapping) -> HumanTask:
    return HumanTask.model_validate(
        {
            **{
                key: value
                for key, value in row.items()
                if key in HumanTask.model_fields
            },
            "spec": json_object(str(row["spec_json"])),
            "response": json_object(str(row["response_json"]))
            if row["response_json"] is not None
            else None,
        },
    )


class WorkflowHumanRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self._uow = uow
        self._registry = registry

    async def create(self, task: HumanTask) -> None:
        await self._uow.session.execute(
            insert(human_tasks).values(
                id=task.id,
                run_id=task.run_id,
                run_revision=task.run_revision,
                assignee_id=task.assignee_id,
                kind=task.kind,
                spec_json=task.spec.model_dump_json(by_alias=True),
                status=task.status,
                created_at=task.created_at,
            )
        )

    async def get(self, task_id: UUID) -> HumanTask:
        row = (
            (
                await self._uow.session.execute(
                    select(human_tasks, runs.c.history_purged_at)
                    .join(runs, runs.c.id == human_tasks.c.run_id)
                    .where(human_tasks.c.id == task_id)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            fail_not_found("Human task not found")
        if row["history_purged_at"] is not None:
            raise ExecutionHistoryExpiredError
        return _task(row)

    async def inline_pending(
        self, assignee_id: UUID, run_id: UUID | None = None
    ) -> tuple[HumanTask, ...]:
        rows = (
            await self._uow.session.execute(
                select(human_tasks)
                .where(
                    human_tasks.c.assignee_id == assignee_id,
                    *([human_tasks.c.run_id == run_id] if run_id is not None else []),
                    human_tasks.c.status == "pending",
                    human_tasks.c.spec_json.cast(JSONB)["delivery"].astext == "inline",
                )
                .order_by(human_tasks.c.created_at, human_tasks.c.id)
                .limit(50)
            )
        ).mappings()
        return tuple(_task(row) for row in rows)

    async def pending(
        self, assignee_id: UUID, limit: int, offset: int, decision: RecordDecision
    ) -> tuple[HumanTask, ...]:
        rows = (
            await self._uow.session.execute(
                select(human_tasks)
                .join(identity_table, identity_table.c.id == human_tasks.c.id)
                .where(
                    identity_table.c.deleted_at.is_(None),
                    selection_predicate(
                        decision.definition, decision.selection("read")
                    ),
                    human_tasks.c.assignee_id == assignee_id,
                    human_tasks.c.status == "pending",
                )
                .order_by(human_tasks.c.created_at, human_tasks.c.id)
                .limit(limit)
                .offset(offset)
            )
        ).mappings()
        return tuple(_task(row) for row in rows)

    async def attach_sources(
        self, task_id: UUID, object_key: str, record_ids: tuple[UUID, ...]
    ) -> None:
        if record_ids:
            await self._uow.session.execute(
                insert(wait_sources),
                [
                    {
                        "id": uuid4(),
                        "wait_id": task_id,
                        "object_key": object_key,
                        "record_id": record_id,
                    }
                    for record_id in set(record_ids)
                ],
            )

    async def pending_counts(
        self, object_key: str, record_ids: tuple[UUID, ...], decision: RecordDecision
    ) -> dict[UUID, int]:
        if not record_ids or not decision.allows("read"):
            return {}
        rows = await self._uow.session.execute(
            select(wait_sources.c.record_id, func.count())
            .select_from(
                wait_sources.join(
                    human_tasks, human_tasks.c.id == wait_sources.c.wait_id
                ).join(identity_table, identity_table.c.id == human_tasks.c.id)
            )
            .where(
                wait_sources.c.object_key == object_key,
                wait_sources.c.record_id.in_(record_ids),
                human_tasks.c.status == "pending",
                identity_table.c.deleted_at.is_(None),
                selection_predicate(decision.definition, decision.selection("read")),
            )
            .group_by(wait_sources.c.record_id)
        )
        return dict(rows.tuples().all())

    async def refresh(self, task_id: UUID, revision: int, spec: HumanSpec) -> None:
        result = await self._uow.session.execute(
            update(human_tasks)
            .where(human_tasks.c.id == task_id, human_tasks.c.status == "pending")
            .values(
                run_revision=revision,
                spec_json=canonical_json(spec.model_dump(mode="json", by_alias=True)),
            )
            .returning(human_tasks.c.id)
        )
        if result.scalar_one_or_none() is None:
            fail_conflict("Human task is no longer waiting")

    async def complete(self, task_id: UUID, response: dict[str, JsonValue]) -> None:
        result = await self._uow.session.execute(
            update(human_tasks)
            .where(human_tasks.c.id == task_id, human_tasks.c.status == "pending")
            .values(
                status="completed",
                response_json=canonical_json(response),
                completed_at=func.clock_timestamp(),
            )
            .returning(human_tasks.c.id)
        )
        if result.scalar_one_or_none() is None:
            fail_conflict("Human task was already resolved")

    async def reconciliation_candidates(self, limit: int) -> tuple[UUID, ...]:
        # Lock in the same run-first order used for responses and cancellation.
        definition = await self._registry.get(self._uow.session, "Task")
        projection = record_table(definition)
        no_record = (
            ~select(identity_table.c.id)
            .where(identity_table.c.id == human_tasks.c.id)
            .correlate(human_tasks)
            .exists()
        )
        waiting_projection = (
            select(projection.c.record_id)
            .where(
                projection.c.record_id == human_tasks.c.id,
                projection.c.workflowStatus.in_(PENDING_WORKFLOW_TASK_STATES),
            )
            .correlate(human_tasks)
            .exists()
        )
        result = await self._uow.session.scalars(
            select(human_tasks.c.id)
            .join(runs, runs.c.id == human_tasks.c.run_id)
            .where(
                human_tasks.c.spec_json.cast(JSONB)["delivery"].astext.is_distinct_from(
                    "inline"
                ),
                or_(
                    and_(
                        human_tasks.c.status == "pending",
                        runs.c.status == "waiting",
                        runs.c.revision == human_tasks.c.run_revision,
                        no_record,
                    ),
                    and_(
                        human_tasks.c.status.in_(("completed", "cancelled")),
                        runs.c.history_purged_at.is_(None),
                        waiting_projection,
                    ),
                ),
            )
            .order_by(runs.c.id, human_tasks.c.id)
            .limit(limit)
            .with_for_update(of=runs)
        )
        return tuple(result)

    async def cancel(self, run_id: UUID) -> tuple[HumanTask, ...]:
        rows = (
            await self._uow.session.execute(
                update(human_tasks)
                .where(
                    human_tasks.c.run_id == run_id, human_tasks.c.status == "pending"
                )
                .values(status="cancelled", completed_at=func.clock_timestamp())
                .returning(human_tasks)
            )
        ).mappings()
        return tuple(_task(row) for row in rows)
