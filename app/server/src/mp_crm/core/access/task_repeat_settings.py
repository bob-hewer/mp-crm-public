"""Authorized configuration of the active series on a normal Task record."""

from dataclasses import dataclass
from datetime import datetime
from uuid import UUID, uuid4

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.task_repeat_scheduler import (
    TaskRepeatScheduler,
    task_timestamp,
)
from mp_crm.records.errors import RecordNotFoundError, fail_conflict, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.task_recurrence import (
    ITaskRepeatRepository,
    RepeatOccurrence,
    TaskRecurrence,
    task_repeat_rule,
)


def can_repeat_task(decision: RecordDecision, record: RecordResult) -> bool:
    return (
        record.values.get("workflowStatus") is None
        and decision.allows("create")
        and decision.field_readable("dueAt")
        and decision.field_readable("lists")
        and decision.field_writable("lists", "create")
        and (
            task_timestamp(record, "dueAt") is None
            or decision.field_writable("dueAt", "create")
        )
    )


@dataclass(frozen=True, slots=True)
class TaskRepeatChange:
    task_id: UUID
    expected_version: int
    model_revision: str
    token: str | None
    rule: TaskRecurrence | None


@dataclass(frozen=True, slots=True)
class TaskRepeatSettingsState:
    occurrence: RepeatOccurrence | None
    can_configure: bool


class TaskRepeatSettings:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        occurrences: ITaskRepeatRepository,
        scheduler: TaskRepeatScheduler,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._scope = scope
        self._occurrences = occurrences
        self._scheduler = scheduler

    async def get(self, actor: UUID, task_id: UUID) -> TaskRepeatSettingsState:
        async def operation() -> TaskRepeatSettingsState:
            decision = await self._authorization.resolve(actor, "Task")
            record = await self._scope.require(decision, task_id, "read")
            allowed = False
            if can_repeat_task(decision, record):
                try:
                    await self._scope.require_many(decision, (task_id,), "update")
                    allowed = True
                except (AccessDeniedError, RecordNotFoundError):
                    pass
            occurrence = (
                await self._occurrences.active(task_id)
                if decision.field_readable("dueAt")
                else None
            )
            return TaskRepeatSettingsState(occurrence, allowed)

        return await self._uow.execute(operation, read=True)

    async def configure(
        self, actor: UUID, change: TaskRepeatChange
    ) -> TaskRepeatSettingsState:
        async def operation() -> TaskRepeatSettingsState:
            decision = await self._authorization.resolve(actor, "Task")
            require_model_revision(decision, change.model_revision)
            record = await self._scope.require(
                decision, change.task_id, "update", lock=True
            )
            if record.version != change.expected_version:
                fail_conflict("The task changed since the repeat rule was opened")
            allowed = can_repeat_task(decision, record)
            if not decision.field_readable("dueAt") or (
                change.rule is not None and not allowed
            ):
                raise AccessDeniedError
            current = await self._occurrences.active(record.id, lock=True)
            if change.token != (current.token if current else None):
                fail_conflict("The task repeat rule changed")
            if change.rule is None:
                if current is not None:
                    await self._occurrences.retire(current)
                return TaskRepeatSettingsState(None, allowed)
            due = task_timestamp(record, "dueAt")
            if due is None and record.values.get("completed") is True:
                fail_value("Reopen the task before enabling repeat on completion")
            rule = task_repeat_rule(
                change.rule.model_dump(mode="json", by_alias=True), due
            )
            current = await self._save_rule(current, record.id, actor, rule, due)
            return TaskRepeatSettingsState(current, allowed)

        return await self._uow.execute(operation)

    async def _save_rule(
        self,
        current: RepeatOccurrence | None,
        task_id: UUID,
        actor: UUID,
        rule: TaskRecurrence,
        due: datetime | None,
    ) -> RepeatOccurrence:
        if current is None:
            current = RepeatOccurrence(uuid4(), 1, task_id, actor, 1, rule, due, due)
            await self._occurrences.insert(current)
        elif (current.rule, current.actor_id, current.slot_at) != (rule, actor, due):
            current = await self._occurrences.replace_rule(
                current, rule=rule, anchor=due, actor_id=actor
            )
        else:
            return current
        if due is not None:
            await self._scheduler.enqueue(current)
        return current
