"""Read and replace personal reminders for an accessible Task."""

from dataclasses import dataclass
from datetime import UTC, datetime
from uuid import UUID, uuid4

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.task_notification_schedule import (
    TaskNotificationScheduler,
    reminder_time,
)
from mp_crm.core.execution.task_repeat_scheduler import task_timestamp
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.models import RecordResult
from mp_crm.records.task_reminders import (
    DeadlineReminder,
    ITaskReminderRepository,
    ReminderRules,
    TaskReminders,
)


@dataclass(frozen=True, slots=True)
class TaskReminderSettingsState:
    schedule: TaskReminders | None
    has_deadline: bool


@dataclass(frozen=True, slots=True)
class TaskReminderChange:
    task_id: UUID
    revision: UUID | None
    rules: ReminderRules


class TaskReminderSettings:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        reminders: ITaskReminderRepository,
        scheduler: TaskNotificationScheduler,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._scope = scope
        self._reminders = reminders
        self._scheduler = scheduler

    async def get(self, actor: UUID, task_id: UUID) -> TaskReminderSettingsState:
        async def operation() -> TaskReminderSettingsState:
            decision = await self._authorization.resolve(actor, "Task")
            record = await self._scope.require(decision, task_id, "read")
            due = (
                decision.field_readable("dueAt")
                and task_timestamp(record, "dueAt") is not None
            )
            return TaskReminderSettingsState(
                await self._reminders.get(task_id, actor), due
            )

        return await self._uow.execute(operation, read=True)

    async def replace(
        self, actor: UUID, change: TaskReminderChange
    ) -> TaskReminderSettingsState:
        async def operation() -> TaskReminderSettingsState:
            decision = await self._authorization.resolve(actor, "Task")
            task = await self._scope.require(
                decision, change.task_id, "read", lock=True
            )
            current = await self._reminders.get(change.task_id, actor)
            if change.revision != (current.revision if current else None):
                fail_conflict("The task reminders changed")
            return await self.apply(
                actor, decision, task, change.rules, current=current
            )

        return await self._uow.execute(operation)

    async def apply(
        self,
        actor: UUID,
        decision: RecordDecision,
        task: RecordResult,
        rules: ReminderRules,
        *,
        current: TaskReminders | None,
    ) -> TaskReminderSettingsState:
        """Apply personal reminder rules within the caller's locked task transaction."""
        if decision.definition.key != "Task":
            fail_value("Personal reminders can only be set for a task")
        due = (
            task_timestamp(task, "dueAt") if decision.field_readable("dueAt") else None
        )
        if current is not None and current.rules == rules:
            return TaskReminderSettingsState(current, due is not None)
        if len(set(rules)) != len(rules):
            fail_value("Choose distinct task reminders")
        start = (
            task_timestamp(task, "startAt")
            if decision.field_readable("startAt")
            else None
        )
        end = (
            task_timestamp(task, "scheduledEndAt")
            if decision.field_readable("scheduledEndAt")
            else None
        )
        _validate_new_rules(rules, current, due, start, end)
        next_schedule = TaskReminders(task.id, actor, uuid4(), rules)
        await self._reminders.save(next_schedule)
        await self._scheduler.enqueue_reminders(
            next_schedule, due, start=start, end=end
        )
        return TaskReminderSettingsState(next_schedule, due is not None)


def _validate_new_rules(
    rules: ReminderRules,
    previous: TaskReminders | None,
    due: datetime | None,
    start: datetime | None,
    end: datetime | None,
) -> None:
    now = datetime.now(UTC)
    for rule in rules:
        if previous is not None and rule in previous.rules:
            continue
        instant = reminder_time(rule, due, start, end)
        if instant is None and isinstance(rule, DeadlineReminder):
            fail_value("Relative reminders require a visible task date")
        if instant is None or instant <= now:
            fail_value("A new reminder must be in the future")
