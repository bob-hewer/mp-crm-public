"""Create the next ordinary Task and advance its series within the job transaction."""

from datetime import UTC, datetime, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.task_copy import task_copy_values
from mp_crm.core.access.task_repeat_settings import can_repeat_task
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.i_job_handler import JobRecordScope
from mp_crm.core.execution.task_repeat_scheduler import (
    TASK_REPEAT_HANDLER,
    TaskRepeatScheduler,
    task_timestamp,
)
from mp_crm.records.errors import RecordNotFoundError
from mp_crm.records.models import RecordResult
from mp_crm.records.task_recurrence import (
    CalendarRepeatRule,
    ITaskRepeatRepository,
    RepeatOccurrence,
)

_EXCLUDED = frozenset({"completed", "dueAt", "subtasks", "startAt", "scheduledEndAt"})


class TaskRepeatPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    task_id: UUID = Field(alias="taskId")
    token: str = Field(min_length=1, max_length=100)

    def matches(self, current: RepeatOccurrence | None, actor: UUID) -> bool:
        return bool(
            current and current.token == self.token and current.actor_id == actor
        )


class TaskRepeatHandler:
    key = TASK_REPEAT_HANDLER

    def __init__(  # noqa: PLR0913 - authorized record access and transactional repeat ports
        self,
        authorization: RecordAuthorization,
        scope: RecordScope,
        relations: AuthorizedRelations,
        records: AuthorizedRecordCommands,
        occurrences: ITaskRepeatRepository,
        scheduler: TaskRepeatScheduler,
    ) -> None:
        self._authorization = authorization
        self._scope = scope
        self._relations = relations
        self._records = records
        self._occurrences = occurrences
        self._scheduler = scheduler

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        try:
            return TaskRepeatPayload.model_validate(payload).model_dump(
                mode="json", by_alias=True
            )
        except ValidationError:
            raise ExecutionValidationError from None

    async def record_scope(self, _payload: dict[str, object]) -> JobRecordScope:
        return JobRecordScope(frozenset({"Task"}))

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> None:
        parsed = TaskRepeatPayload.model_validate(self.validate(payload))
        actor = context.effective_user_id
        if actor is None:
            raise ExecutionValidationError
        if not parsed.matches(await self._occurrences.active(parsed.task_id), actor):
            return
        decision = await self._authorization.resolve(actor, "Task")
        try:
            record = await self._scope.require(
                decision, parsed.task_id, "read", lock=True
            )
        except RecordNotFoundError:
            return
        current = await self._occurrences.active(parsed.task_id, lock=True)
        if current is None or not parsed.matches(current, actor):
            return
        if not can_repeat_task(decision, record):
            raise AccessDeniedError
        due = task_timestamp(record, "dueAt")
        if due != current.slot_at:
            await self._scheduler.reschedule(record.id, due)
            return
        if not isinstance(current.rule, CalendarRepeatRule):
            completed = task_timestamp(record, "completedAt")
            if completed is not None and current.rule.includes(completed):
                await self._create_successor(decision, record, current, None)
            return
        await self._after_deadline(decision, record, current, current.rule)

    async def _after_deadline(
        self,
        decision: RecordDecision,
        record: RecordResult,
        current: RepeatOccurrence,
        rule: CalendarRepeatRule,
    ) -> None:
        slot, anchor = current.slot_at, current.anchor_at
        if slot is None or anchor is None or slot > datetime.now(UTC):
            raise ExecutionValidationError
        next_due = rule.next_due(anchor, slot)
        if next_due is None:
            await self._occurrences.retire(current)
        else:
            await self._create_successor(decision, record, current, next_due)

    async def _create_successor(
        self,
        decision: RecordDecision,
        record: RecordResult,
        current: RepeatOccurrence,
        next_due: datetime | None,
    ) -> None:
        actor = current.actor_id
        values = await task_copy_values(
            self._relations, actor, decision, record, _EXCLUDED
        )
        if next_due is not None:
            values["dueAt"] = next_due.isoformat()
        zone = ZoneInfo(current.rule.time_zone)
        _shift_schedule(
            decision,
            record,
            values,
            zone,
            _schedule_shift(current.slot_at, next_due, zone),
        )
        successor = await self._records.create(
            actor,
            "Task",
            RecordCreate(decision.model_revision, values, time_zone=zone.key),
        )
        occurrence = await self._occurrences.advance(current, successor.id, next_due)
        if next_due is not None:
            await self._scheduler.enqueue(occurrence)


def _shift_schedule(
    decision: RecordDecision,
    record: RecordResult,
    values: dict[str, object],
    zone: ZoneInfo,
    shift: timedelta,
) -> None:
    keys = ["startAt"]
    if not values.get("duration") or values.get("allDay") is True:
        keys.append("scheduledEndAt")
    for key in keys:
        instant = task_timestamp(record, key)
        if (
            instant is None
            or not decision.field_readable(key)
            or not decision.field_writable(key, "create")
        ):
            break
        values[key] = (instant.astimezone(zone) + shift).isoformat()


def _schedule_shift(
    before: datetime | None, after: datetime | None, zone: ZoneInfo
) -> timedelta:
    if before is None or after is None:
        return timedelta()
    return after.astimezone(zone) - before.astimezone(zone)
