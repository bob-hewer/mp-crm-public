"""Preserve the capacity and working-hour promises of existing future bookings."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast
from zoneinfo import ZoneInfo

from mp_crm.orm.board_bookings import board_resources
from mp_crm.orm.task_boards import read_task_types
from mp_crm.records.errors import CalendarPlanError, fail_conflict, fail_value
from mp_crm.records.resource_booking import TARGETS, writing_reservations
from mp_crm.records.resource_intervals import (
    Interval,
    capacity_windows,
    working_windows,
)

if TYPE_CHECKING:
    from collections.abc import Mapping

    from mp_crm.orm.resource_calendar import ResourceStore
    from mp_crm.records.models import RecordResult
    from mp_crm.relations.models import RecordReference
    from mp_crm.relations.writer import RelationPlan


async def require_calendar_plan(
    store: ResourceStore, current: RecordResult, patch: Mapping[str, object]
) -> None:
    if current.object_key != "Task" or writing_reservations():
        return
    if not any(
        field in patch and patch[field] != current.values.get(field)
        for field in ("startAt", "scheduledEndAt", "allDay")
    ):
        return
    graph = await store.graph()
    if not any(
        r.key == "requestedPerformers" for r in graph.definition("Task").relations
    ):
        return
    if await board_resources(
        store.records.session, patch.get("boardId", current.values.get("boardId"))
    ):
        return
    type_id = patch.get("typeId", current.values.get("typeId"))
    if type_id:
        types = await read_task_types(store.records.session)
        if any(t.id == type_id and t.resource_modes.uses_booking for t in types.types):
            raise CalendarPlanError
    if await store.has_task_reservation(current.id):
        raise CalendarPlanError


async def protect_booked_target(
    store: ResourceStore, current: RecordResult, patch: dict[str, object] | None
) -> None:
    key = current.object_key
    if key not in TARGETS and key not in {"ResourceSection", "Contact"}:
        return
    if patch is not None and (
        key not in TARGETS
        or not {"timeZone", "capacity", "workingHours"}.intersection(patch)
    ):
        return
    targets = await store.targets(
        current.id, admin=False, ids={current.id} if key in TARGETS else None
    )
    targets = {
        i: r for i, r in targets.items() if current.id in {i, r.section, r.contact}
    }
    if not targets:
        return
    slots = await store.slots(pools={r.pool for r in targets.values()})
    now = datetime.now(UTC)
    future = [s for s in slots if s.interval.end > now and s.target in targets]
    if not future:
        return
    if patch is None:
        fail_conflict(
            "Release future resource allocations before archiving this record"
        )
    target = targets[current.id]
    zone = ZoneInfo(str(patch.get("timeZone", target.zone)))
    hours = (
        cast("list[str]|tuple[str,...]|None", patch.get("workingHours", target.hours))
        or ()
    )
    capacity = cast("int", patch.get("capacity", target.capacity))
    for s in future:
        remaining = Interval(max(now, s.interval.start), s.interval.end)
        if working_windows(remaining, hours, zone) != [remaining]:
            fail_conflict("Existing reservations fall outside the new working hours")
    window = Interval(
        min(max(now, s.interval.start) for s in future),
        max(s.interval.end for s in future),
    )
    if capacity_windows(
        window, capacity, 0, ((s.interval, s.quantity) for s in future)
    ) != [window]:
        fail_conflict("Existing reservations exceed the new capacity")


def require_section_kind(
    plan: RelationPlan, locked: Mapping[RecordReference, RecordResult]
) -> None:
    endpoint = plan.endpoint
    if (
        endpoint.relation.source.key not in TARGETS
        or endpoint.relation.spec.key != "section"
    ):
        return
    for ref in plan.added:
        section = plan.anchor if endpoint.reverse else locked[ref]
        if (section.values.get("kind") == "person") != (
            endpoint.relation.source.key == "Performer"
        ):
            fail_value("Choose a resource section of the matching kind")
