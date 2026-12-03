"""Explicit interval schedules and signed offsets from record date fields."""

from datetime import UTC, date, datetime, time, timedelta, timezone
from uuid import UUID

from pydantic import AwareDatetime, Field

from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.core.workflows.definition import WorkflowModel
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.timers import field_due_at, occurrence_key

TIMER_HANDLER = HandlerKey("workflow.timer", 1)
SCAN_SIZE = 100
SCAN_SECONDS = 60


class ScheduleSettings(WorkflowModel):
    actor_id: UUID = Field(alias="actorId")
    start_at: AwareDatetime = Field(alias="startAt")
    interval_seconds: int | None = Field(
        default=None, alias="intervalSeconds", ge=60, le=31_536_000, strict=True
    )


class FieldDateSettings(WorkflowModel):
    actor_id: UUID = Field(alias="actorId")
    field_key: str = Field(alias="fieldKey", pattern=r"^[a-zA-Z][a-zA-Z0-9_]{0,62}$")
    offset_seconds: int = Field(
        default=0, alias="offsetSeconds", ge=-31_536_000, le=31_536_000, strict=True
    )
    timezone_offset_minutes: int = Field(
        default=0, alias="timezoneOffsetMinutes", ge=-840, le=840, strict=True
    )


def date_instant(value: object, settings: FieldDateSettings) -> datetime | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        result = value
    elif isinstance(value, date):
        result = datetime.combine(value, time.min)
    elif isinstance(value, str):
        result = datetime.fromisoformat(value)
    else:
        return None
    if result.tzinfo is None:
        result = result.replace(
            tzinfo=timezone(timedelta(minutes=settings.timezone_offset_minutes))
        )
    return result.astimezone(UTC)


def timer_context(version: PublishedWorkflow, actor_id: UUID) -> ExecutionContext:
    return ExecutionContext(
        actor_id,
        actor_id,
        version.id,
        causation_id=version.id,
        origin="workflow",
        suppress_automation=True,
    )


def next_schedule(settings: ScheduleSettings, now: datetime) -> datetime:
    start = settings.start_at.astimezone(UTC)
    interval = settings.interval_seconds
    if start >= now or interval is None:
        return start
    return start + timedelta(
        seconds=(int((now - start).total_seconds() // interval) + 1) * interval
    )


def schedule_request(version: PublishedWorkflow, due: datetime) -> JobRequest:
    settings = ScheduleSettings.model_validate(
        version.definition.trigger.config.get("timer")
    )
    return JobRequest(
        TIMER_HANDLER,
        {
            "versionId": str(version.id),
            "kind": "schedule",
            "scheduledAt": due.isoformat(),
            **_activation(version),
        },
        timer_context(version, settings.actor_id),
        idempotency_key=f"schedule:{version.id}:{due.isoformat()}{_generation_key(version)}",
        run_at=due,
    )


def scan_request(  # noqa: PLR0913 - durable cursor and interval watermark
    version: PublishedWorkflow,
    cycle: datetime,
    *,
    after_id: UUID | None = None,
    initial: bool = True,
    since: datetime | None = None,
    through: datetime | None = None,
) -> JobRequest:
    settings = FieldDateSettings.model_validate(
        version.definition.trigger.config.get("timer")
    )
    return JobRequest(
        TIMER_HANDLER,
        {
            "versionId": str(version.id),
            "kind": "scan",
            "scheduledAt": cycle.isoformat(),
            "initial": initial,
            "afterId": str(after_id) if after_id is not None else None,
            "since": since.isoformat() if since is not None else None,
            "through": through.isoformat() if through is not None else None,
            **_activation(version),
        },
        timer_context(version, settings.actor_id),
        idempotency_key=(
            f"scan-v2:{version.id}:{cycle.isoformat()}:{after_id or 'start'}"
            f"{_generation_key(version)}"
        ),
        run_at=cycle,
    )


def date_request(
    version: PublishedWorkflow, record_id: UUID, value: object
) -> JobRequest | None:
    settings = FieldDateSettings.model_validate(
        version.definition.trigger.config.get("timer")
    )
    instant = date_instant(value, settings)
    if instant is None:
        return None
    due = field_due_at(instant, settings.offset_seconds)
    identity = occurrence_key(
        version.id, record_id, settings.field_key, instant, settings.offset_seconds
    )
    return JobRequest(
        TIMER_HANDLER,
        {
            "versionId": str(version.id),
            "kind": "field_date",
            "scheduledAt": due.isoformat(),
            "recordId": str(record_id),
            "value": instant.isoformat(),
            **_activation(version),
        },
        timer_context(version, settings.actor_id),
        idempotency_key=f"field-date:{identity}{_generation_key(version)}",
        run_at=due,
    )


def _activation(version: PublishedWorkflow) -> dict[str, object]:
    # Generation zero retains the exact payload/hash of already queued legacy jobs.
    return (
        {"activationGeneration": version.activation_generation}
        if version.activation_generation
        else {}
    )


def _generation_key(version: PublishedWorkflow) -> str:
    return f":g{version.activation_generation}" if version.activation_generation else ""
