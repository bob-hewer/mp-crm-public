"""Calendar interval conversion; date storage end is inclusive, HTTP end exclusive."""

from __future__ import annotations

import re
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import TYPE_CHECKING, cast
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from mp_crm.core.contracts.value_shapes import is_boolean, is_text
from mp_crm.records.codec import encode
from mp_crm.records.errors import fail_rule
from mp_crm.records.field_catalogue import record_field_values

if TYPE_CHECKING:
    from mp_crm.presentation.specs import CalendarSpec
    from mp_crm.records.models import ObjectDefinition, RecordResult, ScalarValue

MAX_RANGE_DAYS = 366
_RFC3339 = re.compile(
    "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d{1,6})?)?(?:Z|[+-]\\d"
    "{2}:\\d{2})$"
)
_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_ZONE = re.compile(r"^[A-Za-z0-9_+./-]{1,100}$")


def instant(value: str) -> datetime:
    if not is_text(value) or not _RFC3339.fullmatch(value):
        fail_rule("Calendar time must be RFC3339 with an explicit offset")
    try:
        return datetime.fromisoformat(value).astimezone(UTC)
    except ValueError:
        fail_rule("Invalid calendar time")


def calendar_date(value: str) -> date:
    if not is_text(value) or not _DATE.fullmatch(value):
        fail_rule("Calendar date must be YYYY-MM-DD")
    try:
        return date.fromisoformat(value)
    except ValueError:
        fail_rule("Calendar date does not exist")


def exclusive_date_end(inclusive: date) -> date:
    return inclusive + timedelta(days=1)


def inclusive_date_end(exclusive: date) -> date:
    return exclusive - timedelta(days=1)


def timezone_name(value: str) -> str:
    if not is_text(value) or not _ZONE.fullmatch(value):
        fail_rule("Invalid calendar timeZone")
    try:
        ZoneInfo(value)
    except ZoneInfoNotFoundError:
        fail_rule("Unknown calendar timeZone")
    return value


@dataclass(frozen=True, slots=True)
class CalendarRange:
    start: datetime
    end: datetime
    start_date: date
    end_date: date
    timezone: str


def parse_range(start: str, end: str, zone: str = "UTC") -> CalendarRange:
    first, last = instant(start), instant(end)
    if not timedelta(0) < last - first <= timedelta(days=MAX_RANGE_DAYS):
        fail_rule("Calendar range must be positive and at most 366 days")
    # Dates are client calendar boundaries, not UTC-truncated instant dates.
    first_date, last_date = calendar_date(start[:10]), calendar_date(end[:10])
    if last_date < first_date:
        fail_rule("Calendar date boundaries are inconsistent")
    return CalendarRange(first, last, first_date, last_date, timezone_name(zone))


def event_payload(
    record: RecordResult,
    spec: CalendarSpec,
    definition: ObjectDefinition,
    zone: str = "UTC",
) -> dict[str, object] | None:
    values = record_field_values(record, definition)
    start = values.get(spec.start_field)
    end = values.get(spec.end_field) if spec.end_field else None
    title = values.get(definition.title_field)
    event: dict[str, object] = {
        "recordId": str(record.id),
        "recordVersion": record.version,
        "title": title if isinstance(title, str) and title else str(record.id),
        "values": {key: encode(value) for key, value in values.items()},
    }
    if definition.field(spec.start_field).type == "date":
        interval = _date_event(start, end)
    else:
        interval = _datetime_event(start, end, values, spec, zone)
    if interval is None:
        return None
    event.update(interval)
    _add_event_color(event, values, spec, definition)
    return event


def _date_event(start: object, end: object) -> dict[str, object] | None:
    if (
        type(start) is not date
        or type(end) is not date
        or end < start
        or end == date.max
    ):
        return None
    return {
        "start": start.isoformat(),
        "endExclusive": exclusive_date_end(end).isoformat(),
        "allDay": True,
    }


def _datetime_event(
    start: object,
    end: object,
    values: dict[str, ScalarValue],
    spec: CalendarSpec,
    zone: str,
) -> dict[str, object] | None:
    if not isinstance(start, datetime):
        return None
    if end is None and spec.duration_field:
        duration = values.get(spec.duration_field)
        if isinstance(duration, int) and not isinstance(duration, bool):
            try:
                end = (
                    start.astimezone(ZoneInfo(zone)) + timedelta(days=duration // 86400)
                    if spec.all_day_field
                    and values.get(spec.all_day_field) is True
                    and duration % 86400 == 0
                    else start + timedelta(seconds=duration)
                )
            except OverflowError:
                return None
    if end is not None and (not isinstance(end, datetime) or end <= start):
        return None
    result: dict[str, object] = {
        "start": start.astimezone(UTC).isoformat().replace("+00:00", "Z"),
        "allDay": values.get(spec.all_day_field) is True
        if spec.all_day_field
        else False,
    }
    if isinstance(end, datetime):
        result["endExclusive"] = end.astimezone(UTC).isoformat().replace("+00:00", "Z")
    return result


def _add_event_color(
    event: dict[str, object],
    values: dict[str, ScalarValue],
    spec: CalendarSpec,
    definition: ObjectDefinition,
) -> None:
    if spec.color_field and spec.color_field in values:
        option = values[spec.color_field]
        options = cast(
            "list[dict[str, object]]",
            definition.field(spec.color_field).config.get("options", []),
        )
        color = next(
            (entry["color"] for entry in options if entry["key"] == option), None
        )
        if isinstance(color, str):
            event["color"] = color


def calendar_patch(  # noqa: PLR0913 - explicit mapping and calendar interval inputs
    spec: CalendarSpec,
    definition: ObjectDefinition,
    start: str,
    end_exclusive: str,
    *,
    all_day: bool | None,
    time_zone: str = "UTC",
) -> dict[str, object]:
    if all_day is not None and not is_boolean(all_day):
        fail_rule("allDay must be boolean")
    if spec.point:
        if all_day:
            fail_rule("Calendar points require a time of day")
        return {spec.start_field: instant(start).isoformat()}
    if definition.field(spec.start_field).type == "date":
        return _date_patch(spec, start, end_exclusive, all_day=all_day)
    return _datetime_patch(
        spec, start, end_exclusive, all_day=all_day, time_zone=time_zone
    )


def _date_patch(
    spec: CalendarSpec,
    start: str,
    end_exclusive: str,
    *,
    all_day: bool | None,
) -> dict[str, object]:
    first, last = calendar_date(start), calendar_date(end_exclusive)
    if last <= first or all_day is False or spec.end_field is None:
        fail_rule("Date events require a positive all-day interval")
    return {
        spec.start_field: first.isoformat(),
        spec.end_field: inclusive_date_end(last).isoformat(),
    }


def _datetime_patch(
    spec: CalendarSpec,
    start: str,
    end_exclusive: str,
    *,
    all_day: bool | None,
    time_zone: str,
) -> dict[str, object]:
    patch: dict[str, object] = {}
    first_instant, last_instant = instant(start), instant(end_exclusive)
    if last_instant <= first_instant:
        fail_rule("Event end must follow start")
    patch[spec.start_field] = first_instant.isoformat()
    if spec.end_field:
        patch[spec.end_field] = last_instant.isoformat()
    if spec.duration_field:
        if all_day and spec.all_day_field:
            zone = ZoneInfo(timezone_name(time_zone))
            delta = (
                last_instant.astimezone(zone).date()
                - first_instant.astimezone(zone).date()
            )
        else:
            delta = last_instant - first_instant
        if delta.microseconds:
            fail_rule("Duration mapping requires exact whole seconds")
        patch[spec.duration_field] = delta.days * 86400 + delta.seconds
    if all_day is not None:
        if not is_boolean(all_day):
            fail_rule("allDay must be boolean")
        if spec.all_day_field:
            patch[spec.all_day_field] = all_day
        elif all_day:
            fail_rule("This datetime calendar has no all-day field")
    return patch
