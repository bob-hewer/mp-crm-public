"""Finish-to-start constraints on the affected Task graph."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from graphlib import CycleError, TopologicalSorter
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.records.errors import ValidationRuleError, fail_rule
from mp_crm.records.task_deadline import (
    ScheduleEdit,
    SchedulePreview,
    TaskScheduleTree,
    TaskWindow,
)

if TYPE_CHECKING:
    from collections.abc import Mapping
    from datetime import datetime
    from zoneinfo import ZoneInfo

    from mp_crm.records.models import RecordResult
    from mp_crm.records.task_deadline import ScheduleParent, SchedulePlan


class BlockedTaskDeadlineError(ValidationRuleError):
    def __init__(self, successor: UUID, cap: datetime) -> None:
        self.successor, self.cap = successor, cap
        self.ancestors: set[UUID] = {successor}
        super().__init__("The predecessor finishes after the successor deadline")


@dataclass(slots=True)
class TaskDependencyGraph:
    predecessors: dict[UUID, set[UUID]] = field(default_factory=dict[UUID, set[UUID]])
    milestone_types: dict[UUID, str] = field(default_factory=dict[UUID, str])
    milestones: set[UUID] = field(default_factory=set[UUID])
    private_edges: set[tuple[UUID, UUID]] = field(
        default_factory=set[tuple[UUID, UUID]]
    )

    def validate(self, parents: Mapping[UUID, ScheduleParent]) -> tuple[UUID, ...]:
        sorter = TopologicalSorter(self.predecessors)
        for child, parent in parents.items():
            sorter.add(parent.id, child)
        try:
            return tuple(sorter.static_order())
        except CycleError:
            fail_rule("Task dependencies cannot contain a scheduling cycle")

    def schedule(
        self, tree: TaskScheduleTree, plan: SchedulePlan, zone: ZoneInfo
    ) -> SchedulePlan:
        if not self.predecessors:
            return plan
        order = self.validate(tree.parents)
        if plan.choices:
            return plan
        points: dict[UUID, str] = {}
        caps = tree.deadline_caps()
        # Shifting a parent may move its nested tasks, including predecessors
        # already visited in this pass. Continue until no interval moves.
        for _ in range(len(order) + 1):
            moved = False
            for successor in order:
                if self._shift_successor(
                    tree, successor, caps[successor], points, zone
                ):
                    moved = True
            if not moved:
                return replace(plan, proposed_milestones=points)
            tree.milestones.update(points)
            tree.expand_ancestors(zone)
        message = "Task dependency conflicts with its nested intervals"
        raise ValidationRuleError(message)

    def _shift_successor(
        self,
        tree: TaskScheduleTree,
        successor: UUID,
        cap: datetime | None,
        points: dict[UUID, str],
        zone: ZoneInfo,
    ) -> bool:
        value = tree.windows[successor]
        ends = (tree.windows[key].end for key in self.predecessors.get(successor, ()))
        earliest = max((end for end in ends if end is not None), default=None)
        if earliest is None or value.start is None or value.start >= earliest:
            return False
        shifted = value.shifted(value.start, earliest, zone)
        if any(
            (successor, key) in self.private_edges and tree.windows[key].end == earliest
            for key in self.predecessors[successor]
        ):
            fail_rule("A restricted predecessor constrains this schedule")
        try:
            new = self._bounded(successor, shifted, cap, points, zone)
        except BlockedTaskDeadlineError as error:
            parent = tree.parents.get(successor)
            while parent and parent.inherit:
                error.ancestors.add(parent.id)
                parent = tree.parents.get(parent.id)
            raise
        if value != new:
            tree.move_successor(ScheduleEdit(successor, value, new), zone)
            return True
        return False

    def _bounded(
        self,
        task: UUID,
        value: TaskWindow,
        cap: datetime | None,
        points: dict[UUID, str],
        zone: ZoneInfo,
    ) -> TaskWindow:
        if value.start is None or cap is None:
            return value
        if value.start > cap:
            raise BlockedTaskDeadlineError(task, cap)
        if value.start == cap and task not in self.milestones:
            target = self.milestone_types.get(task)
            if target is None:
                fail_rule("The available task types cannot represent a milestone")
            points[task] = target
            return replace(value, end=value.start)
        if value.end and value.end > cap:
            shorter = value.at_deadline(cap, zone).get("shorten")
            if shorter is None:
                fail_rule("The successor interval cannot fit within its deadline")
            return shorter
        return value


def schedule_plan(  # noqa: PLR0913 - native graph plus optional reserved intervals
    rows: Mapping[UUID, RecordResult],
    parents: Mapping[UUID, ScheduleParent],
    constraints: TaskDependencyGraph,
    edit: ScheduleEdit | None,
    zone: ZoneInfo,
    *,
    overrides: Mapping[UUID, TaskWindow] | None = None,
) -> SchedulePlan:
    windows = {i: TaskWindow.read(row.values) for i, row in rows.items()}
    if overrides:
        windows.update(overrides)
    for key in constraints.milestones:
        windows[key] = windows[key].point()
    if edit:
        windows[edit.id] = edit.before
        if edit.id in constraints.milestones:
            edit = replace(edit, after=edit.after.point())
    try:
        tree = TaskScheduleTree(windows, parents, set(constraints.milestones))
        return constraints.schedule(tree, tree.calculate(edit, zone), zone)
    except OverflowError:
        fail_rule("Task interval is outside the supported date range")


@dataclass(frozen=True, slots=True)
class TaskScheduleSnapshot:
    rows: dict[UUID, RecordResult]
    parents: dict[UUID, ScheduleParent]
    dependencies: TaskDependencyGraph

    def calculate(
        self,
        edit: ScheduleEdit,
        zone: ZoneInfo,
        overrides: Mapping[UUID, TaskWindow] | None = None,
    ) -> SchedulePreview:
        plan = schedule_plan(
            self.rows, self.parents, self.dependencies, edit, zone, overrides=overrides
        )
        return SchedulePreview(self.rows, plan)
