"""Calendar rules for the planned slots of a Task series."""

from calendar import monthrange
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Literal, Protocol, Self
from uuid import UUID
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    TypeAdapter,
    field_validator,
    model_validator,
)

from mp_crm.records.errors import fail_value

type Weekday = Annotated[int, Field(strict=True, ge=0, le=6)]


class TaskRepeatRule(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    time_zone: str = Field(alias="timeZone", min_length=1, max_length=128)
    until: date | None = None

    @field_validator("time_zone")
    @classmethod
    def valid_zone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ZoneInfoNotFoundError, ValueError):
            fail_value("Repeat requires a valid time zone")
        return value


class CompletionRepeatRule(TaskRepeatRule):
    mode: Literal["after_completion"]

    def includes(self, completed_at: datetime) -> bool:
        _require_instant(completed_at)
        return (
            self.until is None
            or completed_at.astimezone(ZoneInfo(self.time_zone)).date() <= self.until
        )


class CalendarRepeatRule(TaskRepeatRule):
    mode: Literal["scheduled"]
    unit: Literal["day", "week", "month", "year"]
    interval: int = Field(default=1, strict=True, ge=1, le=10_000)
    weekdays: tuple[Weekday, ...] = Field(default=(), max_length=7)
    month_position: Literal[-1, 1, 2, 3, 4, 5] | None = Field(
        default=None, alias="monthPosition"
    )

    @model_validator(mode="after")
    def valid_weekdays(self) -> Self:
        if self.month_position is not None and self.unit != "month":
            fail_value("A weekday position requires a monthly repeat")
        if self.weekdays and (
            self.unit != "week" or len(set(self.weekdays)) != len(self.weekdays)
        ):
            fail_value("Choose distinct weekdays for a weekly repeat")
        return self

    def next_due(self, anchor: datetime, previous_due: datetime) -> datetime | None:
        """The successor of a planned slot, independent of when Task was completed."""
        _require_instant(anchor)
        _require_instant(previous_due)
        if previous_due < anchor:
            fail_value("Repeat cursor cannot be earlier than the series anchor")
        zone = ZoneInfo(self.time_zone)
        try:
            first = anchor.astimezone(zone)
            cursor = previous_due.astimezone(zone).date()
            day = self._next_day(first.date(), cursor)
            # A nonexistent wall time moves forward across the gap. An overlap
            # uses the earlier offset, keeping retry and DST behavior deterministic.
            due = (
                datetime.combine(day, first.time(), tzinfo=zone)
                .replace(fold=0)
                .astimezone(UTC)
            )
            return (
                due
                if self.until is None or due.astimezone(zone).date() <= self.until
                else None
            )
        except (OverflowError, ValueError):
            return None  # Outside the representable calendar.

    def _next_day(self, anchor: date, cursor: date) -> date:
        if self.unit == "day":
            elapsed = (cursor - anchor).days
            return anchor + timedelta(
                days=(elapsed // self.interval + 1) * self.interval
            )
        if self.unit == "week":
            days = sorted(self.weekdays or (anchor.weekday(),))
            monday = anchor - timedelta(days=anchor.weekday())
            elapsed_weeks = (cursor - monday).days // 7
            start = monday + timedelta(
                weeks=elapsed_weeks // self.interval * self.interval
            )
            for weekday in days:
                candidate = start + timedelta(days=weekday)
                if candidate > cursor:
                    return candidate
            return start + timedelta(weeks=self.interval, days=days[0])
        stride = self.interval * (12 if self.unit == "year" else 1)
        months = (cursor.year - anchor.year) * 12 + cursor.month - anchor.month
        offset = months // stride * stride
        if self.month_position is not None:
            while True:
                slot = _month_slot(anchor, offset)
                first_weekday, length = monthrange(slot.year, slot.month)
                day = 1 + (anchor.weekday() - first_weekday) % 7
                if self.month_position == -1:
                    day += (length - day) // 7 * 7
                else:
                    day += (self.month_position - 1) * 7
                if day <= length and (candidate := slot.replace(day=day)) > cursor:
                    return candidate
                offset += stride
        candidate = _month_slot(anchor, offset)
        return candidate if candidate > cursor else _month_slot(anchor, offset + stride)


type TaskRecurrence = Annotated[
    CalendarRepeatRule | CompletionRepeatRule, Field(discriminator="mode")
]
_RULE: TypeAdapter[TaskRecurrence] = TypeAdapter(TaskRecurrence)


@dataclass(frozen=True, slots=True)
class RepeatOccurrence:
    series_id: UUID
    position: int
    task_id: UUID
    actor_id: UUID
    revision: int
    rule: TaskRecurrence
    anchor_at: datetime | None
    slot_at: datetime | None

    @property
    def token(self) -> str:
        return f"{self.series_id}:{self.position}:{self.revision}"


class ITaskRepeatRepository(Protocol):
    async def active(
        self, task_id: UUID, *, lock: bool = False
    ) -> RepeatOccurrence | None: ...
    async def insert(self, occurrence: RepeatOccurrence) -> None: ...
    async def replace_rule(
        self,
        previous: RepeatOccurrence,
        *,
        rule: TaskRecurrence,
        anchor: datetime | None,
        actor_id: UUID,
    ) -> RepeatOccurrence: ...
    async def advance(
        self,
        previous: RepeatOccurrence,
        successor: UUID,
        slot_at: datetime | None,
    ) -> RepeatOccurrence: ...
    async def retire(self, occurrence: RepeatOccurrence) -> None: ...


def task_repeat_rule(value: object, due_at: datetime | None) -> TaskRecurrence:
    rule = _RULE.validate_python(value)
    if (due_at is not None) != isinstance(rule, CalendarRepeatRule):
        fail_value(
            "Undated tasks repeat on completion; dated tasks repeat on a schedule"
        )
    if due_at is not None:
        _require_instant(due_at)
        if (
            rule.until is not None
            and due_at.astimezone(ZoneInfo(rule.time_zone)).date() > rule.until
        ):
            fail_value("Repeat end date cannot precede the task's due date")
    return rule


def _require_instant(value: datetime) -> None:
    if value.utcoffset() is None:
        fail_value("Repeat timestamps must include a time zone")


def _month_slot(anchor: date, offset: int) -> date:
    year, month_index = divmod(anchor.year * 12 + anchor.month - 1 + offset, 12)
    month = month_index + 1
    return date(year, month, min(anchor.day, monthrange(year, month)[1]))
