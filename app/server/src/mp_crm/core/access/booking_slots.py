"""Find alternative session starts without changing allocation offsets or capacity."""

from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Self
from uuid import UUID
from zoneinfo import ZoneInfo

from mp_crm.core.access.resource_calendar import check_capacity
from mp_crm.orm.resource_calendar import ReservedInterval, ResourceTarget
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.resource_booking import Allocation
from mp_crm.records.resource_intervals import Interval, working_windows

MAX_ALTERNATIVES = 5


def shifted(window: Interval, delta: timedelta) -> Interval:
    return Interval(window.start + delta, window.end + delta)


@dataclass(frozen=True, slots=True)
class BookedSession:
    id: UUID
    task: UUID
    window: Interval
    slots: tuple[ReservedInterval, ...]

    def moved(self, start: datetime) -> Self:
        delta = start - self.window.start
        return replace(
            self,
            window=shifted(self.window, delta),
            slots=tuple(
                replace(slot, interval=shifted(slot.interval, delta))
                for slot in self.slots
            ),
        )

    def allocations(self) -> list[Allocation]:
        return [
            Allocation(
                id=slot.id,
                targetId=slot.target,
                quantity=slot.quantity,
                startAt=slot.interval.start,
                endAt=slot.interval.end,
            )
            for slot in self.slots
        ]


def available_starts(
    session: BookedSession,
    search: Interval,
    targets: dict[UUID, ResourceTarget],
    occupied: list[ReservedInterval],
    requested: datetime | None,
) -> tuple[datetime, ...]:
    # A session can first fit when an allocation's working window opens or
    # another allocation releases capacity in that pool.
    ids = {slot.id for slot in session.slots}
    blockers = [other for other in occupied if other.id not in ids]
    candidates = {search.start}
    if requested:
        candidates.add(requested)
    for slot in session.slots:
        target = targets[slot.target]
        offset = slot.interval.start - session.window.start
        boundaries = (
            window.start
            for window in working_windows(search, target.hours, ZoneInfo(target.zone))
        )
        candidates.update(boundary - offset for boundary in boundaries)
        candidates.update(
            other.interval.end - offset
            for other in blockers
            if other.pool == target.pool
        )
    available: list[datetime] = []
    for candidate in sorted(candidates):
        moved = session.moved(candidate)
        if not search.includes(moved.window):
            continue
        try:
            check_capacity(moved.allocations(), targets, blockers)
        except VersionConflictError:
            continue
        if len(available) < MAX_ALTERNATIVES or candidate == requested:
            available.append(candidate)
        if len(available) >= MAX_ALTERNATIVES and (
            requested is None or requested <= candidate
        ):
            break
    return tuple(available)
