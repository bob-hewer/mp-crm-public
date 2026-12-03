"""Editable calendar calculations and their inverse, before the shared writer."""

from __future__ import annotations

from dataclasses import dataclass, replace
from datetime import UTC, datetime, time, timedelta
from typing import TYPE_CHECKING
from zoneinfo import ZoneInfo

from mp_crm.presentation.calendar_values import instant, timezone_name
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.codec import decode
from mp_crm.records.errors import fail_rule

if TYPE_CHECKING:
    from collections.abc import Mapping

    from mp_crm.presentation.specs import CalendarSpec
    from mp_crm.records.models import ObjectDefinition

DEFAULT_DURATION = 1800
DAY_SECONDS = 86400


def _instant(value: object) -> datetime | None:
    if isinstance(value, datetime):
        return value.astimezone(UTC)
    return instant(value) if isinstance(value, str) else None


def _seconds(value: object) -> int | None:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


@dataclass(frozen=True, slots=True)
class _Interval:
    start: datetime | None
    end: datetime | None
    seconds: int | None
    all_day: bool


def _interval(spec: CalendarSpec, values: Mapping[str, object]) -> _Interval:
    return _Interval(
        _instant(values.get(spec.start_field)),
        _instant(values.get(spec.end_field)) if spec.end_field else None,
        _seconds(values.get(spec.duration_field)) if spec.duration_field else None,
        bool(spec.all_day_field and values.get(spec.all_day_field) is True),
    )


def _midnight(value: datetime, zone: ZoneInfo) -> datetime:
    return datetime.combine(value.astimezone(zone).date(), time(), zone)


def _duration(start: datetime, end: datetime, *, all_day: bool, zone: ZoneInfo) -> int:
    if all_day:
        delta = _midnight(end, zone).date() - _midnight(start, zone).date()
    else:
        delta = end - start
    if delta <= timedelta(0) or delta.microseconds:
        fail_rule("Event interval requires positive whole seconds")
    return delta.days * DAY_SECONDS + delta.seconds


def _all_day(start: datetime, end: datetime, zone: ZoneInfo) -> _Interval:
    first, last = _midnight(start, zone), _midnight(end, zone)
    if end > last.astimezone(UTC):
        last += timedelta(days=1)
    days = max(1, (last.date() - first.date()).days)
    return _Interval(
        first, first + timedelta(days=days), days * DAY_SECONDS, all_day=True
    )


def _from_duration(
    start: datetime, seconds: int, *, all_day: bool, zone: ZoneInfo
) -> _Interval:
    if seconds <= 0:
        fail_rule("Event duration must be positive")
    if all_day:
        if seconds % DAY_SECONDS:
            fail_rule("All-day duration requires whole days")
        start = _midnight(start, zone)
        end = start + timedelta(days=seconds // DAY_SECONDS)
    else:
        end = start + timedelta(seconds=seconds)
    return _Interval(start, end, seconds, all_day)


def _existing_duration(current: _Interval, previous: _Interval, zone: ZoneInfo) -> int:
    if current.seconds is not None:
        return current.seconds
    if previous.start is not None and previous.end is not None:
        return _duration(
            previous.start, previous.end, all_day=current.all_day, zone=zone
        )
    if current.start is not None and current.end is not None:
        return _duration(current.start, current.end, all_day=current.all_day, zone=zone)
    return DAY_SECONDS if current.all_day else DEFAULT_DURATION


def _calculate(
    spec: CalendarSpec,
    previous: _Interval,
    current: _Interval,
    changes: dict[str, object],
    zone: ZoneInfo,
) -> _Interval:
    start = current.start
    if start is None:
        return replace(current, end=None, seconds=None)
    if previous.all_day and not current.all_day and spec.duration_field not in changes:
        if spec.start_field not in changes:
            start = datetime.combine(
                start.astimezone(zone).date(), time(spec.start_hour), zone
            )
        return _from_duration(
            start.astimezone(UTC), DEFAULT_DURATION, all_day=False, zone=zone
        )
    if current.all_day and not previous.all_day:
        end = current.end or start + timedelta(
            seconds=current.seconds or DEFAULT_DURATION
        )
        return _all_day(start, end, zone)
    if spec.end_field in changes:
        if current.end is None:
            return replace(current, seconds=None)
        seconds = _duration(start, current.end, all_day=current.all_day, zone=zone)
        if (
            spec.duration_field in changes
            and current.seconds is not None
            and current.seconds != seconds
        ):
            fail_rule("Duration must match the supplied start and end")
    elif spec.duration_field in changes:
        if current.seconds is None:
            return replace(current, end=None)
        seconds = current.seconds
    else:
        seconds = _existing_duration(current, previous, zone)
    return _from_duration(start, seconds, all_day=current.all_day, zone=zone)


def calendar_fields(
    definition: ObjectDefinition,
    before: Mapping[str, object],
    changes: dict[str, object],
    time_zone: str = "UTC",
) -> dict[str, object]:
    """Derive end/duration; a start change moves the existing interval as a whole."""
    ui = entity_ui(definition)
    spec = ui.schedule or ui.calendar
    if spec is None or definition.field(spec.start_field).type != "datetime":
        return changes
    keys = spec.temporal_fields
    if not keys.intersection(changes):
        return changes
    zone = ZoneInfo(timezone_name(time_zone))
    defaults = {
        field.key: field.default for field in definition.fields if field.has_default
    }
    incoming = {
        key: decode(definition.field(key), value) if key in keys else value
        for key, value in changes.items()
    }
    current = _interval(spec, {**defaults, **before, **incoming})
    previous = _interval(spec, before)
    try:
        if (
            definition.key == "Task"
            and previous.seconds == 0
            and previous.start is not None
        ):
            point = (
                current.end
                if spec.end_field in changes and spec.start_field not in changes
                else current.start
            )
            result = replace(
                current,
                start=point,
                end=point,
                seconds=0 if point is not None else None,
            )
        elif (
            definition.key == "Task"
            and current.start is not None
            and current.start == current.end
        ):
            # The schedule validates the task type before a point can be committed.
            result = replace(current, seconds=0)
        elif definition.key == "Task" and current.start is None:
            result = replace(current, seconds=None)
        else:
            result = _calculate(spec, previous, current, changes, zone)
    except OverflowError:
        fail_rule("Calendar interval is outside the supported date range")
    patch = dict(changes)
    patch[spec.start_field] = (
        result.start.astimezone(UTC).isoformat() if result.start else None
    )
    if spec.end_field:
        patch[spec.end_field] = (
            result.end.astimezone(UTC).isoformat() if result.end else None
        )
    if spec.duration_field:
        patch[spec.duration_field] = result.seconds
    return {
        key: value
        for key, value in patch.items()
        if key in changes
        or key not in keys
        or decode(definition.field(key), value) != before.get(key)
    }
