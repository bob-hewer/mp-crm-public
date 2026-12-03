"""Reserve all requested resources and the task plan in one transaction."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_requests import (
    RecordCreate,
    RecordPatch,
)
from mp_crm.core.access.resource_calendar import (
    ResourceCalendar,
    check_capacity,
    window_payload,
)
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.execution.task_repeat_scheduler import task_timestamp
from mp_crm.orm.board_bookings import board_resources, managed_session, remember_session
from mp_crm.orm.configuration.translation_text import common_translations
from mp_crm.orm.task_boards import read_task_types
from mp_crm.records.errors import (
    CalendarPlanError,
    RecordNotFoundError,
    fail_conflict,
    fail_model_conflict,
    fail_not_found,
    fail_value,
)
from mp_crm.records.resource_booking import (
    Allocation,
    Fences,
    NewTask,
    ReservationChange,
    reservation_write,
)

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.access.record_commands import AuthorizedRecordCommands
    from mp_crm.core.access.reservation_records import ReservationRecords
    from mp_crm.core.execution.task_deadline_jobs import TaskDeadlineJobs
    from mp_crm.orm.resource_calendar import ReservedInterval, ResourceTarget
    from mp_crm.presentation.i_preference_repository import IPreferenceRepository
    from mp_crm.records.models import RecordResult


@dataclass(frozen=True, slots=True)
class ReservationServices:
    calendar: ResourceCalendar
    records: ReservationRecords
    jobs: TaskDeadlineJobs
    preferences: IPreferenceRepository

    def commands(self, records: AuthorizedRecordCommands) -> Reservations:
        return Reservations(
            self.calendar, records, self.records, self.jobs, self.preferences
        )


class Reservations:
    def __init__(
        self,
        calendar: ResourceCalendar,
        commands: AuthorizedRecordCommands,
        records: ReservationRecords,
        jobs: TaskDeadlineJobs,
        preferences: IPreferenceRepository,
    ) -> None:
        self.records, self.jobs = records, jobs
        self.calendar, self.store, self.commands = calendar, calendar.store, commands
        self.preferences = preferences

    async def document(self, actor: UUID, identifier: UUID) -> dict[str, object]:
        rows = await self.store.slots(reservation=identifier)
        if not rows or (rows[0].booking and rows[0].booking != identifier):
            fail_not_found("Reservation was not found")
        first = rows[0]
        targets = await self.calendar.targets(actor, {s.target for s in rows})
        key = "Booking" if first.booking else "Occupancy"
        root = await self.store.record(key, identifier)
        if root is None:
            fail_not_found("Reservation was not found")
        if not all(t.reserve for t in targets.values()):
            decision = await self.calendar.auth.resolve(actor, key)
            await self.calendar.scope.require(decision, identifier, "read")
            if not decision.field_readable("name") or await self.calendar.visible(
                actor, "Occupancy", {s.id for s in rows}
            ) != {s.id for s in rows}:
                fail_not_found("Reservation was not found")
        versions = (
            {str(t.id): t.version for t in targets.values()}
            | {str(s.id): s.version for s in rows}
            | {str(root.id): root.version}
        )
        if first.task:
            task = await self.calendar.scope.require(
                await self.calendar.auth.resolve(actor, "Task"), first.task, "read"
            )
            versions[str(first.task)] = task.version
        return {
            "id": str(identifier),
            "version": root.version,
            "standalone": first.booking is None,
            "title": first.title,
            "startAt": root.values["startAt"],
            "endAt": root.values["scheduledEndAt"],
            "taskId": str(first.task) if first.task else None,
            "allocations": [
                {
                    "id": str(s.id),
                    "version": s.version,
                    "targetId": str(s.target),
                    "quantity": s.quantity,
                    **window_payload(s.interval),
                }
                for s in rows
            ],
            "expectedVersions": versions,
            "modelRevisions": await self.calendar.revisions(actor),
            "canEdit": all(
                [
                    await self.calendar.editable(actor, targets[s.target], s)
                    for s in rows
                ]
            ),
        }

    async def by_task(self, actor: UUID, identifier: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self.calendar.auth.resolve(actor, "Task")
            await self.calendar.scope.require(decision, identifier, "read")
            rows = await self.store.slots(task=identifier)
            entries: list[dict[str, object]] = []
            for i in dict.fromkeys(s.booking or s.id for s in rows):
                try:
                    entries.append(await self.document(actor, i))
                except (AccessDeniedError, RecordNotFoundError):
                    continue
            return {"reservations": entries}

        return await self.calendar.uow.execute(operation, read=True)

    async def get(self, actor: UUID, identifier: UUID) -> dict[str, object]:
        return await self.calendar.uow.execute(
            lambda: self.document(actor, identifier), read=True
        )

    async def sync_board(
        self, actor: UUID, task: RecordResult, previous_board: object
    ) -> None:
        """Follow task scheduling from any command in its enclosing transaction."""
        if not previous_board and not task.values.get("boardId"):
            return
        db = self.store.records.session
        configured = await board_resources(db, task.values.get("boardId"))
        if not configured and not await managed_session(db, task.id):
            return
        if task.values.get("completed") is True:
            return
        start, end = (
            task_timestamp(task, "startAt"),
            task_timestamp(task, "scheduledEndAt"),
        )
        slots = await self.store.slots(task=task.id)
        managed = await self._active_board_booking(task.id, slots)
        rows = [s for s in slots if managed and s.booking == managed]
        if any(s.target in configured and s not in rows for s in slots):
            fail_conflict(
                "Освободите прежнюю бронь ресурса доски перед изменением сроков"  # noqa: RUF001
            )
        old_targets = await board_resources(db, previous_board) if rows else ()
        if not (managed or (configured and start and end)):
            return
        detail = await self.document(actor, managed) if managed else {}
        fences = Fences.model_validate(
            {
                "expectedVersions": detail.get("expectedVersions", {}),
                "modelRevisions": detail.get("modelRevisions")
                or await self.calendar.revisions(actor),
            }
        )
        if not (configured and start and end):
            if managed:
                if any(s.target not in old_targets for s in rows) and not configured:
                    # Keep manual allocations when leaving the board.
                    await remember_session(db, task.id, None)
                else:
                    await self.write(actor, managed, fences, board_sync=True)
            return
        allocations = self._board_intervals(
            rows, configured, old_targets, start, end, detail.get("startAt")
        )
        targets = await self.calendar.targets(actor, set(configured))
        versions = {
            **fences.expected_versions,
            task.id: task.version,
            **{i: t.version for i, t in targets.items()},
        }
        name = task.values.get("name")
        if not name:
            locale = str((await self.preferences.get(actor)).values["language"])
            wording = await common_translations(db, locale)
            name = ui_message(locale, "resourcesBookingDefaultTitle", wording)
        session = ReservationChange(
            expectedVersions=versions,
            modelRevisions=fences.model_revisions,
            standalone=False,
            startAt=start,
            endAt=end,
            title=str(name),
            taskId=task.id,
            allocations=allocations,
        )
        await self.write(actor, managed, session, board_sync=True)

    @staticmethod
    def _board_intervals(  # noqa: PLR0913 - old allocations and new interval
        rows: list[ReservedInterval],
        configured: tuple[UUID, ...],
        old_targets: tuple[UUID, ...],
        start: datetime,
        end: datetime,
        previous_start: object,
    ) -> list[Allocation]:
        prior = {s.target: s for s in rows}
        allocations = [
            Allocation(
                id=prior[i].id if i in prior else None,
                targetId=i,
                startAt=start,
                endAt=end,
                quantity=prior[i].quantity if i in prior else 1,
            )
            for i in configured
        ]
        if isinstance(previous_start, datetime):
            for slot in rows:
                if slot.target not in old_targets and slot.target not in configured:
                    shift = start - previous_start
                    if slot.interval.end + shift > end:
                        raise CalendarPlanError
                    allocations.append(
                        Allocation(
                            id=slot.id,
                            targetId=slot.target,
                            startAt=slot.interval.start + shift,
                            endAt=slot.interval.end + shift,
                            quantity=slot.quantity,
                        )
                    )
        return allocations

    async def write(  # noqa: C901 - one atomic create/change/release lifecycle
        self,
        actor: UUID,
        identifier: UUID | None,
        change: ReservationChange | Fences,
        *,
        board_sync: bool = False,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            explicit = change if isinstance(change, ReservationChange) else None
            preparing = (
                await self._create_booked_task(actor, explicit, explicit.new_task)
                if explicit and explicit.new_task
                else explicit
            )
            new, claim, implicit = await self._board_allocations(
                actor,
                preparing,
                identifier,
                board_sync=board_sync or bool(explicit and explicit.new_task),
            )
            request_ids: set[UUID] = (
                {a.target_id for a in new.allocations} if new else set()
            )
            old = await self.store.slots(reservation=identifier) if identifier else []
            target_ids = request_ids | {s.target for s in old}
            targets = await self.calendar.targets(actor, target_ids)
            tasks = {s.task for s in old if s.task}
            if new and new.task_id:
                tasks.add(new.task_id)
            await self.store.lock_ids(tasks)
            await self.store.lock_ids(
                target_ids
                | {t.pool for t in targets.values()}
                | ({identifier} if identifier else set())
            )
            targets = await self.calendar.targets(actor, target_ids)
            revisions = await self.calendar.revisions(actor)
            fences = preparing or change
            change_fences = fences.model_copy(
                update={
                    "expected_versions": {
                        **fences.expected_versions,
                        **{i: targets[i].version for i in implicit},
                    }
                }
            )
            await self._check_versions(actor, change_fences, targets, tasks, revisions)
            if identifier:
                old = await self._check_current(actor, identifier, change)
            if new and any(not targets[i].reserve for i in request_ids):
                raise AccessDeniedError
            linked: UUID | None = None
            kept: set[UUID]
            with reservation_write():
                if new:
                    await self._check_resources(
                        new, targets, old, board=claim or board_sync
                    )
                    linked, assignee = await self._assign_task(
                        actor, new, targets, revisions
                    )
                    if linked:
                        tasks.add(linked)
                    result_id, kept = await self._save_rows(
                        actor, identifier, new, targets, revisions, linked, assignee
                    )
                else:
                    kept = set()
                    result_id = None
                for s in old:
                    if s.id not in kept:
                        await self._archive(actor, "Occupancy", s.id)
                if not new and old and old[0].booking:
                    await self._archive(actor, "Booking", old[0].booking)
                released = await self._session_owner(
                    identifier,
                    result_id,
                    old[0].task if old else None,
                    linked,
                    claim=claim,
                )
                for task_id in sorted(tasks) if not board_sync else ():
                    await self._sync_plan(actor, task_id, released=released == task_id)
                return await self.document(actor, result_id) if result_id else {}

        return await self.calendar.uow.execute(operation)

    async def _session_owner(
        self,
        identifier: UUID | None,
        result: UUID | None,
        old: UUID | None,
        linked: UUID | None,
        *,
        claim: bool,
    ) -> UUID | None:
        db = self.store.records.session
        released = None
        if (
            old
            and identifier
            and old != linked
            and identifier == await managed_session(db, old)
        ):
            await remember_session(db, old, None)
            released = old
        if claim and result and linked:
            await remember_session(db, linked, result)
        return released

    async def _active_board_booking(
        self, task: UUID, slots: list[ReservedInterval]
    ) -> UUID | None:
        db = self.store.records.session
        managed = await managed_session(db, task)
        if managed and not any(slot.booking == managed for slot in slots):
            await remember_session(db, task, None)
            return None
        return managed

    async def _board_allocations(
        self,
        actor: UUID,
        new: ReservationChange | None,
        identifier: UUID | None,
        *,
        board_sync: bool,
    ) -> tuple[ReservationChange | None, bool, set[UUID]]:
        if not new or not new.task_id:
            return new, False, set()
        await self.store.lock_ids({new.task_id})
        task = await self.calendar.scope.require(
            await self.calendar.auth.resolve(actor, "Task"), new.task_id, "read"
        )
        ids = await board_resources(
            self.store.records.session, task.values.get("boardId")
        )
        if not ids:
            return new, False, set()
        slots = await self.store.slots(task=new.task_id)
        managed = await self._active_board_booking(new.task_id, slots)
        requested = [a for a in new.allocations if a.target_id in ids]
        if not (board_sync or requested or (managed and managed == identifier)):
            return new, False, set()
        if (managed and managed != identifier) or any(
            s.target in ids and (s.booking or s.id) != identifier for s in slots
        ):
            fail_conflict(
                "У задачи уже есть бронь ресурса доски. Измените существующую бронь"  # noqa: RUF001
            )
        if len({a.target_id for a in requested}) != len(requested):
            fail_value("Ресурс доски можно указать в брони только один раз")  # noqa: RUF001
        if identifier and new.standalone:
            fail_conflict("Освободите отдельный интервал перед созданием брони доски")
        prior = {s.target: s for s in slots if identifier and s.booking == identifier}
        by_target = {a.target_id: a for a in requested}
        implicit = set(ids) - by_target.keys()
        allocations = [a for a in new.allocations if a.target_id not in ids]
        for target in ids:
            allocation = by_target.get(target)
            slot = prior.get(target)
            if allocation and allocation.interval != new.interval:
                fail_value("Board resources must cover the full booked session")
            if allocation and allocation.id and (not slot or allocation.id != slot.id):
                fail_value("Unknown board resource allocation identifier")
            allocations.append(
                Allocation(
                    id=slot.id if slot else None,
                    targetId=target,
                    startAt=new.start_at,
                    endAt=new.end_at,
                    quantity=allocation.quantity
                    if allocation
                    else slot.quantity
                    if slot
                    else 1,
                )
            )
        return (
            new.model_copy(update={"standalone": False, "allocations": allocations}),
            True,
            implicit,
        )

    async def _save(
        self,
        actor: UUID,
        key: str,
        identifier: UUID | None,
        values: dict[str, object],
        revisions: dict[str, str],
    ) -> RecordResult:
        if key in {"Booking", "Occupancy"}:
            return await self.records.save(actor, key, identifier, values)
        if identifier is None:
            return await self.commands.create(
                actor, key, RecordCreate(revisions[key], values)
            )
        row = await self.store.record(key, identifier)
        if row is None:
            fail_not_found("Resource record was not found")
        return await self.commands.update(
            actor, key, identifier, RecordPatch(row.version, revisions[key], values)
        )

    async def _archive(self, actor: UUID, key: str, identifier: UUID) -> None:
        row = await self.store.record(key, identifier)
        if row is None:
            fail_not_found("Reservation was not found")
        await self.records.writer.archive(key, identifier, row.version, actor_id=actor)

    async def sync_existing_task(self, actor: UUID, task: UUID) -> None:
        """Adopt existing session bounds when the board starts planning by booking."""
        with reservation_write():
            await self._sync_plan(actor, task)

    async def _sync_plan(
        self, actor: UUID, task: UUID, *, released: bool = False
    ) -> None:
        root = await self.store.record("Task", task)
        if root is None or root.values.get("completed") is True:
            return
        configured = await board_resources(
            self.store.records.session, root.values.get("boardId")
        )
        if not configured and (type_id := root.values.get("typeId")):
            catalog = await read_task_types(self.store.records.session)
            kind = next((t for t in catalog.types if t.id == type_id), None)
            if not kind or not kind.resource_modes.uses_booking:
                return
        rows = await self.store.slots(task=task)
        if configured:
            managed = await managed_session(self.store.records.session, task)
            if not managed and not released:
                return
            rows = [r for r in rows if managed and r.booking == managed]
        starts = [r.interval.start for r in rows if not r.booking]
        ends = [r.interval.end for r in rows if not r.booking]
        for booking in {r.booking for r in rows if r.booking}:
            record = await self.store.record("Booking", booking)
            if record:
                start, end = record.values["startAt"], record.values["scheduledEndAt"]
                if not isinstance(start, datetime) or not isinstance(end, datetime):
                    fail_value("Booked session has an invalid interval")
                starts.append(start)
                ends.append(end)
        bounds = (min(starts) if starts else None, max(ends) if ends else None)
        if bounds == (
            task_timestamp(root, "startAt"),
            task_timestamp(root, "scheduledEndAt"),
        ):
            return
        updated = await self.records.writer.update(
            "Task",
            task,
            root.version,
            {
                "startAt": bounds[0].isoformat() if bounds[0] else None,
                "scheduledEndAt": bounds[1].isoformat() if bounds[1] else None,
            },
            actor_id=actor,
        )
        await self.jobs.reschedule_interval(
            task,
            task_timestamp(updated, "startAt"),
            task_timestamp(updated, "scheduledEndAt"),
        )

    async def _require_source(self, actor: UUID, new: ReservationChange) -> None:
        lists, objects = await self.calendar.allowed_sources(actor)
        if new.task_id:
            actual_lists, actual_objects = await self.store.task_sources(new.task_id)
            if actual_lists - lists.keys() or actual_objects - objects:
                raise AccessDeniedError
        if new.new_task and (
            (new.new_task.context and new.new_task.context.object_key not in objects)
            or (new.new_task.list_id and new.new_task.list_id not in lists)
        ):
            raise AccessDeniedError

    async def _check_versions(
        self,
        actor: UUID,
        change: Fences,
        targets: dict[UUID, ResourceTarget],
        tasks: set[UUID],
        revisions: dict[str, str],
    ) -> None:
        new = change if isinstance(change, ReservationChange) else None
        keys = {"Booking", "Occupancy"} | {t.key for t in targets.values()}
        if tasks or (new and new.new_task):
            keys.add("Task")
        if any(
            key not in revisions or change.model_revisions.get(key) != revisions[key]
            for key in keys
        ):
            fail_model_conflict()
        if any(
            change.expected_versions.get(i) != target.version
            for i, target in targets.items()
        ):
            fail_conflict("A resource changed; reload availability")
        for task_id in tasks:
            task = await self.calendar.scope.require(
                await self.calendar.auth.resolve(actor, "Task"), task_id, "read"
            )
            if change.expected_versions.get(task_id) != task.version:
                fail_conflict("The task changed; reload its reservation")

    async def _check_current(
        self, actor: UUID, identifier: UUID, change: Fences
    ) -> list[ReservedInterval]:
        new = change if isinstance(change, ReservationChange) else None
        current = await self.document(actor, identifier)
        if not current["canEdit"]:
            raise AccessDeniedError
        old = await self.store.slots(reservation=identifier)
        if (
            any(change.expected_versions.get(s.id) != s.version for s in old)
            or change.expected_versions.get(identifier) != current["version"]
        ):
            fail_conflict("Reservation changed; reload before saving")
        if new and new.standalone != current["standalone"]:
            fail_value("A reservation cannot change its kind")
        return old

    async def _check_resources(
        self,
        new: ReservationChange,
        targets: dict[UUID, ResourceTarget],
        old: list[ReservedInterval],
        *,
        board: bool = False,
    ) -> None:
        old_ids = {s.id for s in old}
        if any(a.id and a.id not in old_ids for a in new.allocations):
            fail_value("Unknown allocation identifier")
        existing = await self.store.slots(
            window=new.interval, pools={t.pool for t in targets.values()}
        )
        check_capacity(
            new.allocations,
            targets,
            [s for s in existing if s.id not in old_ids],
            board=board,
        )

    async def _selected_user(
        self, new: ReservationChange, targets: dict[UUID, ResourceTarget]
    ) -> UUID | None:
        if new.responsible_performer:
            contact = targets[new.responsible_performer].contact
            selected = await self.store.user_for_contact(contact) if contact else None
            if selected is None:
                fail_value("This performer has no linked user account")
            return selected
        return None

    async def _create_booked_task(
        self, actor: UUID, change: ReservationChange, draft: NewTask
    ) -> ReservationChange:
        await self._require_source(actor, change)
        targets = await self.calendar.targets(
            actor, {a.target_id for a in change.allocations}
        )
        if any(not target.reserve for target in targets.values()):
            raise AccessDeniedError
        performer = await self._selected_user(change, targets)
        if performer is None:
            performer = await self._first_performer_user(change, targets)
        values: dict[str, object] = {"name": draft.name}
        if performer:
            values["assignee"] = str(performer)
        if draft.context:
            values["contexts"] = [draft.context.model_dump(mode="json", by_alias=True)]
        if draft.list_id:
            values["lists"] = [str(draft.list_id)]
        if draft.board_id:
            values.update(
                boardId=str(draft.board_id),
                startAt=change.start_at.isoformat(),
                scheduledEndAt=change.end_at.isoformat(),
            )
        if draft.type_id:
            values["typeId"] = draft.type_id
        revision = change.model_revisions.get("Task")
        if not revision:
            fail_model_conflict()
        with reservation_write():
            task = await self.commands.create(
                actor,
                "Task",
                RecordCreate(
                    revision,
                    values,
                    crm_object=draft.context.object_key
                    if draft.context and not draft.list_id
                    else None,
                ),
            )
        return change.model_copy(
            update={
                "new_task": None,
                "task_id": task.id,
                "expected_versions": {
                    **change.expected_versions,
                    task.id: task.version,
                },
            }
        )

    async def _assign_task(
        self,
        actor: UUID,
        new: ReservationChange,
        targets: dict[UUID, ResourceTarget],
        revisions: dict[str, str],
    ) -> tuple[UUID | None, UUID | None]:
        await self._require_source(actor, new)
        linked = new.task_id
        selected = await self._selected_user(new, targets)
        assignee = (
            await self.store.linked("Task", "assignee", linked) if linked else None
        )
        preferred = selected
        if linked and not preferred and not assignee:
            preferred = await self._first_performer_user(new, targets)
        if linked and preferred and preferred != assignee:
            assignee = preferred
            await self._save(
                actor, "Task", linked, {"assignee": str(assignee)}, revisions
            )
        return linked, assignee

    async def _save_rows(  # noqa: PLR0913 - session, assignment and authorized resource records
        self,
        actor: UUID,
        identifier: UUID | None,
        new: ReservationChange,
        targets: dict[UUID, ResourceTarget],
        revisions: dict[str, str],
        linked: UUID | None,
        assignee: UUID | None,
    ) -> tuple[UUID, set[UUID]]:
        stamp = {
            "name": new.title,
            "startAt": new.start_at.isoformat(),
            "scheduledEndAt": new.end_at.isoformat(),
        }
        booking = None
        if not new.standalone:
            booking = (
                await self._save(
                    actor,
                    "Booking",
                    identifier,
                    {
                        **stamp,
                        "task": str(linked) if linked else None,
                        "responsible": str(assignee) if assignee else None,
                    },
                    revisions,
                )
            ).id
        kept: set[UUID] = set()
        for a in new.allocations:
            performer = targets[a.target_id].key == "Performer"
            saved = await self._save(
                actor,
                "Occupancy",
                identifier if new.standalone else a.id,
                {
                    "name": new.title,
                    "startAt": a.start_at.isoformat(),
                    "scheduledEndAt": a.end_at.isoformat(),
                    "quantity": a.quantity,
                    "task": str(linked) if new.standalone and linked else None,
                    "booking": str(booking) if booking else None,
                    "resource": None if performer else str(a.target_id),
                    "performer": str(a.target_id) if performer else None,
                },
                revisions,
            )
            kept.add(saved.id)
        return booking or next(iter(kept)), kept

    async def _first_performer_user(
        self, new: ReservationChange, targets: dict[UUID, ResourceTarget]
    ) -> UUID | None:
        for allocation in new.allocations:
            contact = targets[allocation.target_id].contact
            if contact and (user := await self.store.user_for_contact(contact)):
                return user
        return None
