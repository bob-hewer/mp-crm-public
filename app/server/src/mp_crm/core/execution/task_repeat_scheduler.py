"""Transactional repeat cursor changes and durable delivery requests."""

from datetime import datetime
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.records.models import RecordResult
from mp_crm.records.task_recurrence import (
    CalendarRepeatRule,
    CompletionRepeatRule,
    ITaskRepeatRepository,
    RepeatOccurrence,
)

TASK_REPEAT_HANDLER = HandlerKey("tasks.repeat", 1)


def task_timestamp(record: RecordResult, field: str) -> datetime | None:
    value = record.values.get(field)
    return value if isinstance(value, datetime) else None


class TaskRepeatScheduler:
    def __init__(
        self, occurrences: ITaskRepeatRepository, jobs: IJobRepository
    ) -> None:
        self._occurrences = occurrences
        self._jobs = jobs

    async def enqueue(self, occurrence: RepeatOccurrence) -> None:
        # The persisted author of the rule supplies execution authority, even when
        # a different user with access edited the deadline or completed the task.
        await self._jobs.enqueue(
            JobRequest(
                TASK_REPEAT_HANDLER,
                {"taskId": str(occurrence.task_id), "token": occurrence.token},
                ExecutionContext(
                    occurrence.actor_id, occurrence.actor_id, uuid4(), origin="schedule"
                ),
                idempotency_key=f"task-repeat:{occurrence.token}",
                run_at=occurrence.slot_at,
            )
        )

    async def reschedule(self, task_id: UUID, due: datetime | None) -> None:
        current = await self._occurrences.active(task_id, lock=True)
        if current is None or current.slot_at == due:
            return
        rule = current.rule
        if isinstance(rule, CompletionRepeatRule):
            # A dated rule needs an explicit interval chosen by the user.
            await self._occurrences.retire(current)
            return
        if due is None:
            await self._occurrences.replace_rule(
                current,
                rule=CompletionRepeatRule(
                    mode="after_completion", timeZone=rule.time_zone, until=rule.until
                ),
                anchor=None,
                actor_id=current.actor_id,
            )
        elif (
            rule.until is not None
            and due.astimezone(ZoneInfo(rule.time_zone)).date() > rule.until
        ):
            await self._occurrences.retire(current)
        else:
            await self.enqueue(
                await self._occurrences.replace_rule(
                    current, rule=rule, anchor=due, actor_id=current.actor_id
                )
            )

    async def completion_changed(
        self, before: RecordResult, after: RecordResult
    ) -> None:
        if before.values.get("completed") == after.values.get("completed"):
            return
        current = await self._occurrences.active(after.id, lock=True)
        if current is None or isinstance(current.rule, CalendarRepeatRule):
            return
        completed = task_timestamp(after, "completedAt")
        if completed is None:
            # Any queued delivery for the previous completion is now stale.
            await self._occurrences.replace_rule(
                current, rule=current.rule, anchor=None, actor_id=current.actor_id
            )
        elif current.rule.includes(completed):
            await self.enqueue(current)
        else:
            await self._occurrences.retire(current)

    async def cancel(self, task_id: UUID) -> None:
        current = await self._occurrences.active(task_id, lock=True)
        if current is not None:
            await self._occurrences.retire(current)
