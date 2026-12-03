"""Deliver personal Task notices through the existing worker transaction."""

from datetime import UTC, datetime, time, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

from pydantic import ValidationError

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.i_job_handler import JobRecordScope
from mp_crm.core.execution.task_notification_schedule import (
    DELIVERY,
    TASK_NOTIFICATION_HANDLER,
    ReminderDelivery,
    TaskDigestDelivery,
    TaskNotificationScheduler,
    digest_on,
    digest_settings,
    reminder_time,
)
from mp_crm.core.execution.task_repeat_scheduler import task_timestamp
from mp_crm.core.execution.user_notifications import IUserNotificationRepository
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.errors import RecordNotFoundError
from mp_crm.records.task_reminders import ITaskReminderRepository


class TaskNotificationHandler:
    key = TASK_NOTIFICATION_HANDLER

    def __init__(  # noqa: PLR0913 - scope, projections, and transactional delivery ports
        self,
        authorization: RecordAuthorization,
        scope: RecordScope,
        queries: AuthorizedRecordQueries,
        reminders: ITaskReminderRepository,
        notifications: IUserNotificationRepository,
        preferences: IPreferenceRepository,
        schedule: TaskNotificationScheduler,
    ) -> None:
        self._authorization = authorization
        self._scope = scope
        self._queries = queries
        self._reminders = reminders
        self._notifications = notifications
        self._preferences = preferences
        self._schedule = schedule

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        try:
            return DELIVERY.validate_python(payload).model_dump(
                mode="json", by_alias=True
            )
        except ValidationError:
            raise ExecutionValidationError from None

    async def record_scope(self, _payload: dict[str, object]) -> JobRecordScope:
        return JobRecordScope(frozenset({"Task"}))

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> None:
        actor = context.effective_user_id
        if actor is None:
            raise ExecutionValidationError
        delivery = DELIVERY.validate_python(payload)
        if isinstance(delivery, ReminderDelivery):
            await self._reminder(actor, delivery)
        else:
            await self._digest(actor, delivery)

    async def _reminder(self, actor: UUID, delivery: ReminderDelivery) -> None:
        decision = await self._authorization.resolve(actor, "Task")
        if not decision.allows("read"):
            return
        try:
            task = await self._scope.require(
                decision, delivery.task_id, "read", lock=True
            )
        except RecordNotFoundError:
            return
        if task.values.get("completed") is True:
            return
        schedule = await self._reminders.get(task.id, actor)
        if (
            schedule is None
            or schedule.revision != delivery.revision
            or delivery.position >= len(schedule.rules)
        ):
            return
        due = (
            task_timestamp(task, "dueAt") if decision.field_readable("dueAt") else None
        )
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
        if (
            reminder_time(schedule.rules[delivery.position], due, start, end)
            != delivery.run_at
        ):
            return
        await self._notifications.deliver(
            actor, "task_reminder", delivery.delivery_key(), {"taskId": str(task.id)}
        )

    async def _digest(self, actor: UUID, delivery: TaskDigestDelivery) -> None:
        await self._preferences.lock(actor)
        state = await self._preferences.get(actor)
        setting = digest_settings(state.values)
        if setting is None:
            return
        zone = ZoneInfo(setting[0])
        now = datetime.now(UTC)
        local_day = now.astimezone(zone).date()
        if setting != (delivery.zone, time(delivery.hour, delivery.minute)):
            # Redirect an outstanding delivery after the calendar-based schedule
            # was upgraded, or after the user's day start changed.
            await self._schedule.enqueue_digest(actor, digest_on(local_day, setting))
            return
        await self._schedule.enqueue_digest(
            actor,
            digest_on(max(local_day, delivery.day) + timedelta(days=1), setting),
        )
        decision = await self._authorization.resolve(actor, "Task")
        if not decision.allows("read") or not all(
            decision.query_field_readable(field)
            for field in ("dueAt", "completed", "startAt", "scheduledEndAt")
        ):
            return
        start = datetime.combine(local_day, time(), zone).astimezone(UTC).isoformat()
        end = (
            datetime.combine(local_day + timedelta(days=1), time(), zone)
            .astimezone(UTC)
            .isoformat()
        )
        open_tasks = {"field": "completed", "op": "eq", "value": False}
        before = {"field": "dueAt", "op": "lt", "value": start}
        overdue = await self._queries.count(actor, "Task", [open_tasks, before])
        today = await self._queries.count(
            actor,
            "Task",
            [
                open_tasks,
                {"field": "startAt", "op": "lt", "value": end},
                {
                    "logic": "or",
                    "filters": [
                        {"field": "scheduledEndAt", "op": "gt", "value": start},
                        {
                            "logic": "and",
                            "filters": [
                                {"field": "scheduledEndAt", "op": "is_null"},
                                {"field": "startAt", "op": "gte", "value": start},
                            ],
                        },
                    ],
                },
            ],
        )
        await self._notifications.deliver(
            actor,
            "task_digest",
            local_day.isoformat(),
            {
                "day": local_day.isoformat(),
                "today": today,
                "overdue": overdue,
                "policyRevision": decision.policy.revision,
            },
        )
