"""Schedule task reminders and daily digests on the shared durable queue."""

from datetime import UTC, date, datetime, time, timedelta
from typing import Annotated, Literal, cast
from uuid import UUID, uuid4
from zoneinfo import ZoneInfo

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, TypeAdapter

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.presentation.preferences import task_day_start
from mp_crm.records.task_reminders import (
    DeadlineReminder,
    ITaskReminderRepository,
    ReminderRule,
    TaskReminders,
)

TASK_NOTIFICATION_HANDLER = HandlerKey("tasks.notify", 1)


class ReminderDelivery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["reminder"] = "reminder"
    task_id: UUID = Field(alias="taskId")
    revision: UUID
    position: int = Field(ge=0, lt=10, strict=True)
    run_at: AwareDatetime = Field(alias="runAt")

    def delivery_key(self) -> str:
        return f"reminder:{self.revision}:{self.position}:{self.run_at.isoformat()}"


class TaskDigestDelivery(BaseModel):
    model_config = ConfigDict(extra="forbid")
    kind: Literal["digest"] = "digest"
    day: date
    zone: str
    hour: int = Field(ge=0, lt=24, strict=True)
    minute: int = Field(default=0, ge=0, lt=60, strict=True)

    def delivery_key(self) -> str:
        key = f"digest:{self.day}:{self.zone}:{self.hour}"
        return f"{key}:{self.minute}" if self.minute else key

    def run_at(self) -> datetime:
        return datetime.combine(
            self.day, time(self.hour, self.minute), ZoneInfo(self.zone)
        ).astimezone(UTC)


type TaskNotificationDelivery = Annotated[
    ReminderDelivery | TaskDigestDelivery, Field(discriminator="kind")
]
DELIVERY: TypeAdapter[TaskNotificationDelivery] = TypeAdapter(TaskNotificationDelivery)


def reminder_time(
    rule: ReminderRule,
    due: datetime | None,
    start: datetime | None = None,
    end: datetime | None = None,
) -> datetime | None:
    if not isinstance(rule, DeadlineReminder):
        return rule.run_at.astimezone(UTC)
    due = {"before_start": start, "before_end": end, "before_deadline": due}[rule.kind]
    if due is None:
        return None
    try:
        return due.astimezone(UTC) - timedelta(minutes=rule.minutes)
    except OverflowError:
        return None


def digest_settings(values: dict[str, object]) -> tuple[str, time] | None:
    calendar = values.get("taskCalendar")
    if not is_string_object(calendar) or calendar.get("dailyDigest") is not True:
        return None
    return cast("str", values.get("timeZone", "UTC")), task_day_start(values)


def digest_on(day: date, setting: tuple[str, time]) -> TaskDigestDelivery:
    zone, start = setting
    return TaskDigestDelivery(day=day, zone=zone, hour=start.hour, minute=start.minute)


class TaskNotificationScheduler:
    def __init__(
        self, jobs: IJobRepository, reminders: ITaskReminderRepository
    ) -> None:
        self._jobs = jobs
        self._reminders = reminders

    async def enqueue_reminders(
        self,
        schedule: TaskReminders,
        due: datetime | None,
        *,
        relative_only: bool = False,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> None:
        now = datetime.now(UTC)
        requests: list[JobRequest] = []
        for position, rule in enumerate(schedule.rules):
            if relative_only and not isinstance(rule, DeadlineReminder):
                continue
            instant = reminder_time(rule, due, start, end)
            if instant is None or instant <= now:
                continue
            payload = ReminderDelivery(
                taskId=schedule.task_id,
                revision=schedule.revision,
                position=position,
                runAt=instant,
            )
            requests.append(self._request(schedule.recipient, payload, instant))
        if requests:
            await self._jobs.enqueue_many(tuple(requests))

    async def reschedule(
        self,
        task_id: UUID,
        due: datetime | None,
        start: datetime | None = None,
        end: datetime | None = None,
    ) -> None:
        if any((due, start, end)):
            for schedule in await self._reminders.for_task(task_id):
                await self.enqueue_reminders(
                    schedule, due, relative_only=True, start=start, end=end
                )

    async def update_digest(
        self,
        user_id: UUID,
        before: dict[str, object],
        after: dict[str, object],
    ) -> None:
        request = self.next_digest_request(user_id, before, after, datetime.now(UTC))
        if request is not None:
            await self._jobs.enqueue(request)

    @staticmethod
    def next_digest_request(
        user_id: UUID,
        before: dict[str, object],
        after: dict[str, object],
        now: datetime,
    ) -> JobRequest | None:
        setting = digest_settings(after)
        if setting is None or setting == digest_settings(before):
            return None
        day = now.astimezone(ZoneInfo(setting[0])).date()
        payload = digest_on(day, setting)
        if payload.run_at() <= now:
            payload = digest_on(day + timedelta(days=1), setting)
        return TaskNotificationScheduler._request(user_id, payload, payload.run_at())

    async def enqueue_digest(self, user_id: UUID, payload: TaskDigestDelivery) -> None:
        await self._jobs.enqueue(self._request(user_id, payload, payload.run_at()))

    @staticmethod
    def _request(
        actor: UUID, payload: TaskNotificationDelivery, instant: datetime
    ) -> JobRequest:
        # Whole-hour digests published before the day-start preference share the
        # same idempotency key and payload as their existing queued delivery.
        exclude = (
            {"minute"}
            if isinstance(payload, TaskDigestDelivery) and not payload.minute
            else None
        )
        return JobRequest(
            TASK_NOTIFICATION_HANDLER,
            payload.model_dump(mode="json", by_alias=True, exclude=exclude),
            ExecutionContext(actor, actor, uuid4(), origin="schedule"),
            idempotency_key=payload.delivery_key(),
            run_at=instant,
        )
