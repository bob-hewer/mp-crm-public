"""Independent Task interval and deadline constraints over an active hierarchy."""

from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime, time, timedelta
from typing import TYPE_CHECKING, Literal
from uuid import UUID

from mp_crm.records.errors import (
    TaskHierarchyCycleError,
    ValidationRuleError,
    fail_rule,
)

if TYPE_CHECKING:
    from collections.abc import Mapping
    from zoneinfo import ZoneInfo

    from mp_crm.records.models import RecordResult, ScalarValue


Choice = Literal["shorten", "move"]
SCHEDULE_FIELDS = frozenset(
    {"startAt", "scheduledEndAt", "duration", "dueAt", "allDay"}
)
TASK_DEADLINE_FIELDS = SCHEDULE_FIELDS | {
    "predecessors",
    "successors",
    "typeId",
    "parent",
    "subtasks",
    "lists",
    "workflowStatus",
}


class TaskDeadlineExceededError(ValidationRuleError):
    def __init__(self, cap: datetime, zone: ZoneInfo) -> None:
        super().__init__(
            "Интервал выходит за крайний срок {deadline:%d.%m.%Y %H:%M %Z}. "
            "Выберите более раннее время или измените крайний срок."
        )
        self.deadline = cap.astimezone(zone)

    def __str__(self) -> str:
        return super().__str__().format(deadline=self.deadline)


def _stamp(value: object) -> datetime | None:
    return value if isinstance(value, datetime) else None


def _midnight(stamp: datetime, zone: ZoneInfo, *, ceil: bool = False) -> datetime:
    local = stamp.astimezone(zone)
    day = local.date() + timedelta(days=ceil and local.time() != time.min)
    return datetime.combine(day, time.min, zone).astimezone(UTC)


@dataclass(frozen=True, slots=True)
class TaskWindow:
    start: datetime | None
    end: datetime | None
    due: datetime | None
    all_day: bool

    @classmethod
    def read(cls, values: Mapping[str, object]) -> TaskWindow:
        return cls(
            _stamp(values.get("startAt")),
            _stamp(values.get("scheduledEndAt")),
            _stamp(values.get("dueAt")),
            values.get("allDay") is True,
        )

    def point(self) -> TaskWindow:
        stamp = self.start or self.end
        return replace(self, start=stamp, end=stamp)

    def values(self) -> dict[str, ScalarValue]:
        return {
            "startAt": self.start,
            "scheduledEndAt": self.end,
            "dueAt": self.due,
            "allDay": self.all_day,
        }

    def duration(self, zone: ZoneInfo) -> int | None:
        if self.start is None or self.end is None:
            return None
        if self.all_day:
            days = self.end.astimezone(zone).date() - self.start.astimezone(zone).date()
            return int(days.total_seconds())
        return int((self.end - self.start).total_seconds())

    def shifted(
        self, origin: datetime, destination: datetime, zone: ZoneInfo
    ) -> TaskWindow:
        elapsed = destination - origin
        # Whole-day siblings advance by the same calendar days across DST.
        # Timed siblings advance by the exact elapsed interval.
        local_origin, local_end = origin.astimezone(zone), destination.astimezone(zone)
        days = (local_end.date() - local_origin.date()).days + int(
            local_end.time() > local_origin.time()
        )

        def shift(value: datetime | None) -> datetime | None:
            if value is None:
                return None
            if self.all_day:
                day = value.astimezone(zone).date() + timedelta(days=days)
                return datetime.combine(day, time.min, zone).astimezone(UTC)
            return value + elapsed

        return replace(self, start=shift(self.start), end=shift(self.end))

    def at_deadline(self, cap: datetime, zone: ZoneInfo) -> dict[Choice, TaskWindow]:
        end = _midnight(cap, zone) if self.all_day else cap
        choices: dict[Choice, TaskWindow] = {}
        if self.start is None or self.start < end:
            choices["shorten"] = replace(self, end=end)
        if self.end is not None and self.start is not None:
            if self.all_day:
                length = (
                    self.end.astimezone(zone).date()
                    - self.start.astimezone(zone).date()
                )
                start = (end.astimezone(zone) - length).astimezone(UTC)
            else:
                start = self.start + (end - self.end)
            choices["move"] = replace(self, start=start, end=end)
        return choices


@dataclass(frozen=True, slots=True)
class ScheduleOrigin:
    previous: RecordResult
    time_zone: str
    milestones: frozenset[UUID]


@dataclass(frozen=True, slots=True)
class ScheduleEdit:
    id: UUID
    before: TaskWindow
    after: TaskWindow
    choice: Choice | None = None


@dataclass(frozen=True, slots=True)
class SchedulePlan:
    windows: dict[UUID, TaskWindow]
    reasons: dict[UUID, str]
    choices: dict[Choice, TaskWindow]
    selected: TaskWindow | None = None
    proposed_milestones: dict[UUID, str] = field(default_factory=dict[UUID, str])


@dataclass(frozen=True, slots=True)
class SchedulePreview:
    rows: dict[UUID, RecordResult]
    plan: SchedulePlan


@dataclass(frozen=True, slots=True)
class ScheduleParent:
    id: UUID
    expand: bool
    inherit: bool
    auto_schedule: bool


class TaskScheduleTree:
    def __init__(
        self,
        windows: dict[UUID, TaskWindow],
        parents: Mapping[UUID, ScheduleParent],
        milestones: set[UUID] | None = None,
    ) -> None:
        self.windows = dict(windows)
        self.parents = parents
        self.milestones = milestones or set()
        self.children: dict[UUID, list[UUID]] = defaultdict(list)
        for child, parent in parents.items():
            self.children[parent.id].append(child)
        self.reasons: dict[UUID, str] = {}

    def _set(self, key: UUID, window: TaskWindow, reason: str) -> None:
        if window != self.windows[key]:
            self.windows[key] = window
            self.reasons[key] = reason

    def _descendants(
        self, key: UUID, *, inherit: bool = False, expand: bool = False
    ) -> list[UUID]:
        result: list[UUID] = []
        queue = deque(self.children.get(key, ()))
        while queue:
            child = queue.popleft()
            edge = self.parents[child]
            if (inherit and not edge.inherit) or (expand and not edge.expand):
                continue
            result.append(child)
            queue.extend(self.children.get(child, ()))
        return result

    def _resize_children(self, edit: ScheduleEdit, zone: ZoneInfo) -> None:
        current, old = self.windows[edit.id], edit.before
        descendants = self._descendants(edit.id, inherit=True)
        shared = self._descendants(edit.id, inherit=True, expand=True)
        first = min((v for i in shared if (v := self.windows[i].start)), default=None)
        if (
            current.start
            and first
            and current.start != old.start
            and first < current.start
        ):
            for child in descendants:
                self._set(
                    child,
                    self.windows[child].shifted(first, current.start, zone),
                    "groupShift",
                )
        if current.end and old.end and current.end < old.end:
            for child in descendants:
                value = self.windows[child]
                end = _midnight(current.end, zone) if value.all_day else current.end
                if value.start and value.start >= end:
                    start = current.start
                    if value.all_day and start:
                        start = _midnight(start, zone, ceil=True)
                    self._set(
                        child, replace(value, start=start, end=end), "parentBounds"
                    )
                elif value.end and value.end > end:
                    self._set(child, replace(value, end=end), "parentBounds")

    def calculate(self, edit: ScheduleEdit | None, zone: ZoneInfo) -> SchedulePlan:
        if edit:
            self._set(edit.id, edit.after, "direct")
        order = self._order()
        caps = self._deadline_caps(order)
        if edit:
            root = self.windows[edit.id]
            cap = caps[edit.id]
            if (
                cap
                and root.end
                and root.end > cap
                and edit.before.due != edit.after.due
            ):
                choices = root.at_deadline(cap, zone)
                if edit.choice is None:
                    return SchedulePlan(self.windows, self.reasons, choices)
                if edit.choice not in choices:
                    fail_rule("This deadline cannot accommodate the selected interval")
                self._set(edit.id, choices[edit.choice], "deadlineChoice")
            self._resize_children(edit, zone)
        selected = self.windows[edit.id] if edit and edit.choice else None
        self._limit_intervals(order, caps, zone)
        self._expand_ancestors(order, caps, zone)
        return SchedulePlan(self.windows, self.reasons, {}, selected)

    def _limit_intervals(
        self, order: list[UUID], caps: dict[UUID, datetime | None], zone: ZoneInfo
    ) -> None:
        for i in order:
            cap, value = caps[i], self.windows[i]
            if (
                value.start
                and value.end
                and (
                    value.end < value.start
                    or (value.end == value.start and i not in self.milestones)
                )
            ):
                fail_rule("The parent cannot accommodate a positive task interval")
            if (
                cap
                and value.start
                and value.start >= cap
                and value.end is not None
                and i not in self.milestones
            ):
                raise TaskDeadlineExceededError(cap, zone)
            if cap and value.end and value.end > cap:
                shorter = value.at_deadline(cap, zone).get("shorten")
                if shorter is None:
                    raise TaskDeadlineExceededError(cap, zone)
                self._set(i, shorter, "deadlineLimit")

    def _expand_ancestors(
        self, order: list[UUID], caps: dict[UUID, datetime | None], zone: ZoneInfo
    ) -> None:
        for child in reversed(order):
            edge = self.parents.get(child)
            if edge is None or not edge.expand or not edge.auto_schedule:
                continue
            parent = edge.id
            nested, outer = self.windows[child], self.windows[parent]
            start, end = outer.start, outer.end
            if nested.start and (start is None or nested.start < start):
                start = _midnight(nested.start, zone) if outer.all_day else nested.start
            if nested.end and (end is None or nested.end > end):
                end = (
                    _midnight(nested.end, zone, ceil=True)
                    if outer.all_day
                    else nested.end
                )
            cap = caps[parent]
            if cap and end and end > cap:
                raise TaskDeadlineExceededError(cap, zone)
            self._set(parent, replace(outer, start=start, end=end), "childBounds")

    def _deadline_caps(self, order: list[UUID]) -> dict[UUID, datetime | None]:
        caps: dict[UUID, datetime | None] = {}
        for i in order:
            value = self.windows[i]
            parent = self.parents.get(i)
            cap = caps.get(parent.id) if parent and parent.inherit else None
            if cap and value.due and value.due > cap:
                self._set(i, replace(value, due=cap), "ancestorDeadline")
            caps[i] = self.windows[i].due or cap
        return caps

    def _order(self) -> list[UUID]:
        roots = [i for i in self.windows if i not in self.parents]
        order = [i for root in roots for i in (root, *self._descendants(root))]
        if len(order) != len(self.windows):
            raise TaskHierarchyCycleError
        return order

    def deadline_caps(self) -> dict[UUID, datetime | None]:
        return self._deadline_caps(self._order())

    def expand_ancestors(self, zone: ZoneInfo) -> None:
        order = self._order()
        caps = self._deadline_caps(order)
        self._limit_intervals(order, caps, zone)
        self._expand_ancestors(order, caps, zone)

    def move_successor(self, edit: ScheduleEdit, zone: ZoneInfo) -> None:
        self._set(edit.id, edit.after, "predecessor")
        self._resize_children(edit, zone)
