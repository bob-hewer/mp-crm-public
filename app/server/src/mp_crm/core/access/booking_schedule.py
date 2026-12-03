"""Resolve bookings against scoped resource calendars before applying a schedule."""

from collections import defaultdict
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta
from uuid import UUID
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field

from mp_crm.core.access.booking_slots import BookedSession, available_starts
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.resource_reservations import Reservations
from mp_crm.orm.resource_calendar import ReservedInterval
from mp_crm.records.booking_schedule import BookingChoice
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.resource_booking import ReservationChange
from mp_crm.records.resource_intervals import Interval
from mp_crm.records.task_deadline import ScheduleEdit, TaskWindow
from mp_crm.records.task_dependency_graph import TaskScheduleSnapshot


class ReservationDocument(BaseModel):
    title: str
    standalone: bool
    start: datetime = Field(alias="startAt")
    end: datetime = Field(alias="endAt")
    versions: dict[UUID, int] = Field(alias="expectedVersions")
    revisions: dict[str, str] = Field(alias="modelRevisions")
    can_edit: bool = Field(alias="canEdit")


@dataclass(slots=True)
class BookingPlan:
    edit: ScheduleEdit
    shortened: bool = False
    trims: dict[UUID, TaskWindow] = field(default_factory=dict[UUID, TaskWindow])
    booked: set[UUID] = field(default_factory=set[UUID])
    overrides: dict[UUID, TaskWindow] = field(default_factory=dict[UUID, TaskWindow])
    due: dict[UUID, datetime] = field(default_factory=dict[UUID, datetime])
    versions: dict[str, int] = field(default_factory=dict[str, int])
    conflicts: list[dict[str, object]] = field(default_factory=list[dict[str, object]])
    moves: dict[UUID, BookedSession] = field(default_factory=dict[UUID, BookedSession])
    accepted: set[UUID] = field(default_factory=set[UUID])


@dataclass(frozen=True, slots=True)
class BookingRequest:
    actor: UUID
    choices: dict[UUID, BookingChoice]
    confirm_parents: frozenset[UUID]
    zone: ZoneInfo


class BookingSchedules:
    def __init__(self, reservations: Reservations) -> None:
        self.reservations = reservations
        self.store = reservations.store

    async def resolve(
        self, data: TaskScheduleSnapshot, edit: ScheduleEdit, req: BookingRequest
    ) -> BookingPlan:
        plan = BookingPlan(edit)
        targets = set(data.dependencies.predecessors)
        if targets:
            by_task: dict[UUID, dict[UUID, list[ReservedInterval]]] = defaultdict(
                lambda: defaultdict(list)
            )
            for slot in await self.store.slots(tasks=targets):
                if slot.task:
                    by_task[slot.task][slot.booking or slot.id].append(slot)
            plan.booked.update(by_task)
            order = data.dependencies.validate(data.parents)
            for key in order:
                if key in by_task:
                    await self._task(data, plan, req, key, by_task[key])
            plan.due = {
                key: plan.due[key] for key in reversed(order) if key in plan.due
            }
        if req.choices.keys() - plan.accepted:
            fail_conflict(
                "The affected reservations changed; preview the schedule again"
            )
        if req.confirm_parents - plan.due.keys():
            fail_conflict("The parent deadline changes are stale")
        return plan

    async def _document(self, actor: UUID, identifier: UUID) -> ReservationDocument:
        document = ReservationDocument.model_validate(
            await self.reservations.document(actor, identifier)
        )
        if not document.can_edit:
            raise AccessDeniedError
        return document

    async def _task(
        self,
        data: TaskScheduleSnapshot,
        plan: BookingPlan,
        req: BookingRequest,
        task: UUID,
        groups: dict[UUID, list[ReservedInterval]],
    ) -> None:
        # Probe boundaries independently of deadlines. After selecting a session,
        # the same graph computes the actual schedule with all caps restored.
        windows = {
            i: replace(plan.overrides.get(i, TaskWindow.read(row.values)), due=None)
            for i, row in data.rows.items()
        }
        probe = replace(
            plan.edit,
            before=replace(plan.edit.before, due=None),
            after=replace(plan.edit.after, due=None),
        )
        rough = data.calculate(probe, req.zone, windows).plan
        predecessors = data.dependencies.predecessors.get(task, set())
        boundary = max(
            (w for p in predecessors if (w := rough.windows[p].end)), default=None
        )
        if boundary is None or not any(
            rough.windows[p].end != TaskWindow.read(data.rows[p].values).end
            for p in predecessors
        ):
            return
        calendar = self.reservations.calendar
        decision = await calendar.auth.resolve(req.actor, "Task")
        await calendar.scope.require(decision, task, "read")
        if not decision.field_readable("startAt") or not decision.field_readable(
            "scheduledEndAt"
        ):
            raise AccessDeniedError
        sessions: list[BookedSession] = []
        for identifier, slots in groups.items():
            record = await self.store.record(
                "Booking" if slots[0].booking else "Occupancy", identifier
            )
            if record is None:
                fail_conflict("A linked reservation changed")
            start, end = record.values["startAt"], record.values["scheduledEndAt"]
            if not isinstance(start, datetime) or not isinstance(end, datetime):
                fail_value("The reservation has an invalid interval")
            sessions.append(
                BookedSession(
                    identifier, task, Interval.checked(start, end), tuple(slots)
                )
            )
        ends = {key: rough.windows[key] for key in predecessors}
        for session in sorted(sessions, key=lambda item: (item.window.start, item.id)):
            drivers = {
                key: value
                for key, value in ends.items()
                if value.end and value.end > session.window.start
            }
            if not drivers:
                continue
            eligible = all(
                key not in plan.booked
                and value.end != TaskWindow.read(data.rows[key].values).end
                and (value.start is None or value.start < session.window.start)
                for key, value in drivers.items()
            )
            trims = (
                {
                    key: replace(
                        value,
                        end=session.window.start,
                        due=TaskWindow.read(data.rows[key].values).due,
                    )
                    for key, value in drivers.items()
                }
                if eligible
                else {}
            )
            await self._conflict(
                req,
                plan,
                session,
                max(value.end for value in drivers.values() if value.end),
                trims,
            )
            if session.id in plan.accepted and session.id not in plan.moves:
                ends.update(trims)
        actual = [plan.moves.get(s.id, s).window for s in sessions]
        window = replace(
            TaskWindow.read(data.rows[task].values),
            start=min(w.start for w in actual),
            end=max(w.end for w in actual),
        )
        plan.overrides[task] = window
        if not plan.conflicts and window.end:
            self._deadlines(data, plan, req, task, window.end)

    def _deadlines(
        self,
        data: TaskScheduleSnapshot,
        plan: BookingPlan,
        req: BookingRequest,
        task: UUID,
        end: datetime,
    ) -> None:
        current = task
        while True:
            value = plan.overrides.get(
                current, TaskWindow.read(data.rows[current].values)
            )
            if value.due and value.due < end:
                plan.due[current] = end
                plan.overrides[current] = replace(value, due=end)
                if current != task and current not in req.confirm_parents:
                    plan.conflicts.append(
                        {
                            "id": str(current),
                            "reason": "parentDeadline",
                            "choices": [
                                {
                                    "key": "extendDeadline",
                                    "after": {"dueAt": end.isoformat()},
                                }
                            ],
                        }
                    )
            parent = data.parents.get(current)
            if not parent or not parent.inherit:
                break
            current = parent.id

    async def _conflict(
        self,
        req: BookingRequest,
        plan: BookingPlan,
        session: BookedSession,
        boundary: datetime,
        trims: dict[UUID, TaskWindow],
    ) -> None:
        doc = await self._document(req.actor, session.id)
        plan.versions.update({str(i): v for i, v in doc.versions.items()})
        choice = req.choices.get(session.id)
        if choice and choice.action == "shortenPredecessor" and trims:
            for key, window in trims.items():
                if key == plan.edit.id:
                    plan.shortened = True
                    plan.edit = replace(
                        plan.edit, after=replace(plan.edit.after, end=window.end)
                    )
                else:
                    plan.trims[key] = window
                    plan.overrides[key] = window
            plan.accepted.add(session.id)
            return
        targets = await self.reservations.calendar.targets(
            req.actor, {s.target for s in session.slots}
        )
        search = Interval(boundary, boundary + timedelta(days=366))
        occupied = await self.store.slots(
            window=search, pools={t.pool for t in targets.values()}
        )
        replaced = {s.id for moved in plan.moves.values() for s in moved.slots}
        occupied = [s for s in occupied if s.id not in replaced]
        occupied.extend(s for moved in plan.moves.values() for s in moved.slots)
        slots = available_starts(
            session, search, targets, occupied, choice.start_at if choice else None
        )
        if choice:
            if (
                choice.action != "moveBooking"
                or choice.start_at not in slots
                or choice.start_at is None
            ):
                fail_conflict("The chosen booking slot is no longer available")
            plan.moves[session.id] = session.moved(choice.start_at)
            plan.accepted.add(session.id)
            return
        choices: list[dict[str, object]] = []
        if trims:
            choices.append(
                {
                    "key": "shortenPredecessor",
                    "after": {"scheduledEndAt": session.window.start.isoformat()},
                }
            )
        for start in slots[:5]:
            after = session.moved(start).window
            choices.append(
                {
                    "key": "moveBooking",
                    "after": {
                        "startAt": start.isoformat(),
                        "scheduledEndAt": after.end.isoformat(),
                    },
                }
            )
        plan.conflicts.append(
            {
                "id": str(session.id),
                "taskId": str(session.task),
                "reason": "bookingOverlap",
                "choices": choices,
            }
        )

    async def move(self, actor: UUID, session: BookedSession) -> None:
        doc = await self._document(actor, session.id)
        await self.reservations.write(
            actor,
            session.id,
            ReservationChange(
                expectedVersions=doc.versions,
                modelRevisions=doc.revisions,
                standalone=doc.standalone,
                title=doc.title,
                taskId=session.task,
                startAt=session.window.start,
                endAt=session.window.end,
                allocations=session.allocations(),
            ),
        )
