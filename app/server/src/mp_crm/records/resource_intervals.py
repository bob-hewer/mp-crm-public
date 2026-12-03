"""Working windows and capacity for half-open reservations in UTC."""

from __future__ import annotations

import re
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime, time, timedelta
from typing import TYPE_CHECKING, Self

from mp_crm.records.errors import fail_value

if TYPE_CHECKING:
    from collections.abc import Iterable, Sequence
    from zoneinfo import ZoneInfo


_CLOCK = re.compile(r"([1-7]) ([0-2]\d:[0-5]\d)-([0-2]\d:[0-5]\d)")
MINUTES_PER_DAY = 24 * 60
DAY = timedelta(days=1)


@dataclass(frozen=True, slots=True, order=True)
class Interval:
    start: datetime
    end: datetime

    @classmethod
    def checked(cls, start: datetime, end: datetime) -> Self:
        if (
            start.tzinfo is None
            or end.tzinfo is None
            or end.astimezone(UTC) <= start.astimezone(UTC)
        ):
            fail_value(
                "Supply an interval with explicit time zones and a positive duration"
            )
        return cls(start.astimezone(UTC), end.astimezone(UTC))

    def includes(self, other: Interval) -> bool:
        return self.start <= other.start and other.end <= self.end


def merged(windows: Iterable[Interval]) -> list[Interval]:
    result: list[Interval] = []
    for x in sorted(windows):
        if result and x.start <= result[-1].end:
            result[-1] = Interval(result[-1].start, max(result[-1].end, x.end))
        else:
            result.append(x)
    return result


def intersect(first: Sequence[Interval], second: Sequence[Interval]) -> list[Interval]:
    a, b = 0, 0
    overlap: list[Interval] = []
    while a < len(first) and b < len(second):
        x, y = first[a], second[b]
        start, end = max(x.start, y.start), min(x.end, y.end)
        if start < end:
            overlap.append(Interval(start, end))
        if x.end <= y.end:
            a += 1
        if y.end <= x.end:
            b += 1
    return overlap


def parse_hours(hours: Sequence[str]) -> dict[int, list[tuple[int, int]]]:
    result: dict[int, list[tuple[int, int]]] = defaultdict(list)
    for item in hours:
        match = _CLOCK.fullmatch(item)
        if match is None:
            fail_value("Working hours require ISO weekday and HH:MM-HH:MM")
        day, begin, finish = match.groups()

        def minutes(raw: str) -> int:
            hour, minute = raw.split(":")
            return int(hour) * 60 + int(minute)

        first, last = minutes(begin), minutes(finish)
        if first >= MINUTES_PER_DAY or last > MINUTES_PER_DAY or first == last:
            fail_value("Invalid working hours")
        result[int(day)].append(
            (first, last + MINUTES_PER_DAY if last < first else last)
        )
    return dict(result)


def _wall_windows(start: datetime, end: datetime) -> list[Interval]:
    """Split at offset changes so repeated and skipped wall times remain exact."""
    zone = start.tzinfo
    if zone is None:
        fail_value("Working hours require a time zone")
    begin, end_wall = start.replace(tzinfo=None), end.replace(tzinfo=None)
    candidates = sorted(
        {d.replace(fold=fold).astimezone(UTC) for d in (start, end) for fold in (0, 1)}
    )
    first, last = candidates[0], candidates[-1]
    if first.astimezone(zone).utcoffset() == last.astimezone(zone).utcoffset():
        return [Interval(first, last)] if first < last else []
    # A weekly interval spans at most one local day. Locate its offset transition
    # to the second, then evaluate each monotonic segment in local wall time.
    low, high = first, last
    offset = first.astimezone(zone).utcoffset()
    while (high - low).total_seconds() > 1:
        mid = low + timedelta(seconds=int((high - low).total_seconds()) // 2)
        if mid.astimezone(zone).utcoffset() == offset:
            low = mid
        else:
            high = mid
    result: list[Interval] = []
    for a, b in ((first, high), (high, last)):
        local_offset = a.astimezone(zone).utcoffset() or timedelta(0)
        x = max(a, (begin - local_offset).replace(tzinfo=UTC))
        y = min(b, (end_wall - local_offset).replace(tzinfo=UTC))
        if x < y:
            result.append(Interval(x, y))
    return merged(result)


def working_windows(
    window: Interval, hours: Sequence[str], zone: ZoneInfo
) -> list[Interval]:
    if not hours:
        return [window]
    schedule = parse_hours(hours)
    result: list[Interval] = []
    day = window.start.astimezone(zone).date() - DAY
    final = window.end.astimezone(zone).date()
    while day <= final:
        local = datetime.combine(day, time.min, zone)
        for start, end in schedule.get(day.isoweekday(), ()):
            for interval in _wall_windows(
                local + timedelta(minutes=start), local + timedelta(minutes=end)
            ):
                first, last = (
                    max(window.start, interval.start),
                    min(window.end, interval.end),
                )
                if first < last:
                    result.append(Interval(first, last))
        day += DAY
    return merged(result)


def capacity_windows(
    window: Interval,
    capacity: int,
    needed: int,
    allocations: Iterable[tuple[Interval, int]],
) -> list[Interval]:
    events: dict[datetime, int] = defaultdict(int)
    events[window.start] = events[window.end] = 0
    for interval, quantity in allocations:
        start, end = max(window.start, interval.start), min(window.end, interval.end)
        if start < end:
            events[start] += quantity
            events[end] -= quantity
    result: list[Interval] = []
    used = 0
    last = window.start
    for stamp, delta in sorted(events.items()):
        if last < stamp and capacity - used >= needed:
            result.append(Interval(last, stamp))
        used += delta
        last = stamp
    return merged(result)
