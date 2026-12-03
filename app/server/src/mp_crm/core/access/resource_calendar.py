"""Project visible resources, calendar entries and common free intervals."""

from collections import defaultdict
from datetime import timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.board_bookings import managed_sessions
from mp_crm.orm.resource_calendar import ReservedInterval, ResourceStore, ResourceTarget
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.errors import (
    BoardBookingConflictError,
    fail_conflict,
    fail_not_found,
    fail_value,
)
from mp_crm.records.resource_booking import (
    RESOURCE_OBJECTS,
    TARGETS,
    Allocation,
    Availability,
    CalendarWindow,
)
from mp_crm.records.resource_intervals import (
    Interval,
    capacity_windows,
    intersect,
    working_windows,
)


def window_payload(interval: Interval) -> dict[str, object]:
    return {"startAt": interval.start.isoformat(), "endAt": interval.end.isoformat()}


def check_capacity(
    allocations: list[Allocation],
    targets: dict[UUID, ResourceTarget],
    existing: list[ReservedInterval],
    *,
    board: bool = False,
) -> None:
    occupied: dict[UUID, list[tuple[Interval, int]]] = defaultdict(list)
    for slot in existing:
        occupied[slot.pool].append((slot.interval, slot.quantity))
    for allocation in allocations:
        target = targets[allocation.target_id]
        window = allocation.interval
        if working_windows(window, target.hours, ZoneInfo(target.zone)) != [window]:
            if board:
                raise BoardBookingConflictError(str(target.id), "workingHours")
            fail_conflict("The allocation is outside resource working hours")
        if capacity_windows(
            window, target.capacity, allocation.quantity, occupied[target.pool]
        ) != [window]:
            if board:
                raise BoardBookingConflictError(str(target.id), "capacity")
            fail_conflict("Insufficient resource capacity")
        occupied[target.pool].append((window, allocation.quantity))


class ResourceCalendar:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        store: ResourceStore,
    ) -> None:
        self.uow, self.auth, self.scope, self.store = uow, authorization, scope, store

    async def decision(self, actor: UUID, key: str) -> RecordDecision | None:
        try:
            return await self.auth.resolve(actor, key)
        except AccessDeniedError:
            return None

    async def visible(self, actor: UUID, key: str, ids: set[UUID]) -> set[UUID]:
        decision = await self.decision(actor, key)
        if not decision or not ids or not decision.allows("read"):
            return set()
        return await self.scope.visible_ids(decision, tuple(ids))

    async def targets(
        self, actor: UUID, ids: set[UUID] | None = None
    ) -> dict[UUID, ResourceTarget]:
        section = await self.auth.resolve(actor, "ResourceSection")
        section.require("read")
        rows = await self.store.targets(actor, admin=section.administrator, ids=ids)
        sections = await self.visible(
            actor, "ResourceSection", {r.section for r in rows.values()}
        )
        allowed: set[UUID] = set()
        for key in TARGETS:
            decision = await self.decision(actor, key)
            if (
                decision
                and all(
                    decision.field_readable(field)
                    for field in (
                        "name",
                        "section",
                        "timeZone",
                        "workingHours",
                        "showInCalendar",
                    )
                )
                and (key == "Performer" or decision.field_readable("capacity"))
            ):
                allowed |= await self.visible(
                    actor,
                    key,
                    {
                        i
                        for i, r in rows.items()
                        if r.key == key and r.section in sections
                    },
                )
        if ids is not None and ids != allowed:
            fail_not_found("Resource was not found")
        return {i: r for i, r in rows.items() if i in allowed}

    async def revisions(self, actor: UUID) -> dict[str, str]:
        revision = (await self.auth.resolve(actor, "ResourceSection")).model_revision
        return dict.fromkeys(sorted(RESOURCE_OBJECTS | {"Task"}), revision)

    async def catalog(self, actor: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            rows = await self.targets(actor)
            accounts = await self.store.contacts_with_accounts(
                {r.contact for r in rows.values() if r.contact}
            )
            sections = await self.store.sections()
            visible = await self.visible(actor, "ResourceSection", set(sections))
            decision = await self.auth.resolve(actor, "ResourceSection")
            return {
                "sections": [
                    section
                    for i, section in sections.items()
                    if i in visible
                    and decision.field_readable("name")
                    and decision.field_readable("kind")
                ],
                "targets": [
                    {**r.payload(), "canAssign": r.contact in accounts}
                    for r in rows.values()
                ],
                "modelRevisions": await self.revisions(actor),
            }

        return await self.uow.execute(operation, read=True)

    async def editable(
        self, actor: UUID, target: ResourceTarget, slot: ReservedInterval
    ) -> bool:
        if target.manage:
            return True
        if not target.reserve:
            return False
        if slot.task is None:
            return slot.creator == actor
        task = await self.store.record("Task", slot.task)
        return task is not None and (
            task.created_by == actor
            or await self.store.linked("Task", "assignee", slot.task) == actor
        )

    async def calendar(self, actor: UUID, query: CalendarWindow) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            targets = await self.targets(actor, set(query.target_ids))
            slots = await self.store.slots(
                window=query.interval, pools={r.pool for r in targets.values()}
            )
            visible = await self.visible(actor, "Occupancy", {s.id for s in slots})
            bookings = await self.visible(
                actor, "Booking", {s.booking for s in slots if s.booking}
            )
            tasks = await self.visible(actor, "Task", {s.task for s in slots if s.task})
            names = {
                key: bool(
                    (decision := await self.decision(actor, key))
                    and decision.field_readable("name")
                )
                for key in ("Booking", "Occupancy")
            }
            result: list[dict[str, object]] = []
            for s in slots:
                for r in targets.values():
                    if s.pool != r.pool:
                        continue
                    row = {
                        "targetId": str(r.id),
                        **window_payload(s.interval),
                        "quantity": s.quantity,
                        "busy": True,
                    }
                    if (
                        s.target == r.id
                        and (r.reserve or s.id in visible)
                        and (r.reserve or not s.booking or s.booking in bookings)
                        and (not s.task or s.task in tasks)
                        and (
                            r.reserve or names["Booking" if s.booking else "Occupancy"]
                        )
                    ):
                        row.update(
                            id=str(s.id),
                            version=s.version,
                            title=s.title,
                            busy=False,
                            canEdit=await self.editable(actor, r, s),
                        )
                        if s.task:
                            row["taskId"] = str(s.task)
                        if s.booking:
                            row["bookingId"] = str(s.booking)
                    result.append(row)
            return {"slots": result}

        return await self.uow.execute(operation, read=True)

    async def available(self, actor: UUID, query: Availability) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            window = query.interval
            if window.end - window.start > timedelta(days=366):
                fail_value("Availability search is limited to one year")
            targets = await self.targets(
                actor, {a.target_id for a in query.requirements}
            )
            needed: dict[UUID, int] = defaultdict(int)
            pools: dict[UUID, ResourceTarget] = {}
            windows = [window]
            for requirement in query.requirements:
                target = targets[requirement.target_id]
                needed[target.pool] += requirement.quantity
                pools[target.pool] = target
                windows = intersect(
                    windows,
                    working_windows(window, target.hours, ZoneInfo(target.zone)),
                )
            slots = await self.store.slots(window=window, pools=set(pools))

            def free_intervals(exclude: UUID | None = None) -> list[dict[str, object]]:
                free = windows
                for pool, target in pools.items():
                    available = capacity_windows(
                        window,
                        target.capacity,
                        needed[pool],
                        (
                            (s.interval, s.quantity)
                            for s in slots
                            if s.pool == pool
                            and (exclude is None or s.booking != exclude)
                        ),
                    )
                    free = intersect(free, available)
                return [
                    window_payload(w)
                    for w in free
                    if (w.end - w.start).total_seconds() >= query.duration_seconds
                ]

            response: dict[str, object] = {"intervals": free_intervals()}
            if query.include_rescheduling:
                visible = await self.visible(
                    actor, "Task", {s.task for s in slots if s.task}
                )
                sessions = await managed_sessions(self.store.records.session, visible)
                response["rescheduling"] = {
                    str(task): free_intervals(booking)
                    for task, booking in sessions.items()
                }
            return response

        return await self.uow.execute(operation, read=True)

    async def allowed_sources(self, actor: UUID) -> tuple[dict[UUID, str], set[str]]:
        enabled = await self.store.enabled_lists()
        visible = await self.visible(actor, "TaskList", set(enabled))
        relation = (await self.store.graph()).get("Task", "contexts")
        configured_owners = await self.store.configured_booking_owners()
        objects: set[str] = set()
        for definition in relation.targets:
            ui = entity_ui(definition)
            if (
                ui.tasks_enabled
                and configured_owners.get(definition.id, ui.booking_enabled)
                and (decision := await self.decision(actor, definition.key))
                and decision.allows("read")
            ):
                objects.add(definition.key)
        return {i: enabled[i] for i in visible}, objects

    async def sources(self, actor: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            lists, objects = await self.allowed_sources(actor)
            return {
                "objects": [{"objectKey": k, "label": k} for k in sorted(objects)],
                "lists": [
                    {"id": str(i), "name": v}
                    for i, v in sorted(lists.items(), key=lambda p: p[1])
                ],
            }

        return await self.uow.execute(operation, read=True)
