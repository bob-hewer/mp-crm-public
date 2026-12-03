"""Reconcile date-dependent Task jobs when the effective deadline changes."""

from datetime import datetime
from uuid import UUID

from mp_crm.core.execution.task_notification_schedule import TaskNotificationScheduler
from mp_crm.core.execution.task_repeat_scheduler import TaskRepeatScheduler


class TaskDeadlineJobs:
    def __init__(
        self, repeats: TaskRepeatScheduler, notices: TaskNotificationScheduler
    ) -> None:
        self._repeats = repeats
        self._notices = notices

    async def reschedule(self, task_id: UUID, due: datetime | None) -> None:
        await self._repeats.reschedule(task_id, due)
        await self._notices.reschedule(task_id, due)

    async def reschedule_interval(
        self, task_id: UUID, start: datetime | None, end: datetime | None
    ) -> None:
        await self._notices.reschedule(task_id, None, start, end)
