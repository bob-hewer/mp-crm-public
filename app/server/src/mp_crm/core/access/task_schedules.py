"""Authorize schedule previews and re-evaluate the complete change before writing."""

from dataclasses import dataclass, field
from uuid import UUID
from zoneinfo import ZoneInfo

from mp_crm.calculations.calendar_fields import calendar_fields
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.booking_schedule import (
    BookingPlan,
    BookingRequest,
    BookingSchedules,
)
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.resource_constraints import require_calendar_plan
from mp_crm.presentation.calendar_values import timezone_name
from mp_crm.records.booking_schedule import BookingChoice
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.serialization import record_payload
from mp_crm.records.task_deadline import (
    SCHEDULE_FIELDS,
    Choice,
    ScheduleEdit,
    SchedulePlan,
    SchedulePreview,
    TaskWindow,
)
from mp_crm.records.task_dependency_graph import BlockedTaskDeadlineError


@dataclass(frozen=True, slots=True)
class TaskScheduleChange:
    id: UUID
    patch: RecordPatch
    choice: Choice | None
    versions: dict[str, int]
    bookings: dict[UUID, BookingChoice] = field(
        default_factory=dict[UUID, BookingChoice]
    )
    parents: frozenset[UUID] = frozenset()


def _dates(decision: RecordDecision, window: TaskWindow) -> dict[str, object]:
    return {
        k: encode(v) for k, v in window.values().items() if decision.field_readable(k)
    }


class TaskSchedules:
    def __init__(  # noqa: PLR0913 - authorized graph and resource owners
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        scope: RecordScope,
        runtime: ICalculationRuntime,
        commands: AuthorizedRecordCommands,
        bookings: BookingSchedules,
    ) -> None:
        self._uow, self._authorization, self._scope = uow, authorization, scope
        self._runtime, self._commands = runtime, commands
        self.bookings = bookings

    async def schedule(
        self, actor: UUID, change: TaskScheduleChange, *, apply: bool
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor, "Task")
            patch = change.patch
            require_model_revision(decision, patch.model_revision)
            if not patch.values or not patch.values.keys() <= SCHEDULE_FIELDS:
                fail_value("Supply Task schedule fields for this operation")
            decision.validate_values(patch.values, "update")
            row = await self._scope.require(decision, change.id, "update", lock=apply)
            if row.version != patch.expected_version:
                fail_conflict("The task changed; preview its schedule again")
            zone = timezone_name(patch.time_zone)
            expanded = calendar_fields(
                decision.definition, row.values, patch.values, zone
            )
            decision.validate_values(expanded, "update")
            normalized = {
                key: decode(decision.definition.field(key), v)
                for key, v in expanded.items()
            }
            await require_calendar_plan(self.bookings.store, row, normalized)
            edit = ScheduleEdit(
                change.id,
                TaskWindow.read(row.values),
                TaskWindow.read(row.values | normalized),
                change.choice,
            )
            preview, booking = await self._preview(
                decision, edit, zone, change, apply=apply
            )
            plan = preview.plan
            versions, changes = await self._project(decision, preview)
            conflicts: list[dict[str, object]] = (
                [
                    {
                        "id": str(change.id),
                        "reason": "deadlineInsideInterval",
                        "choices": [
                            {"key": key, "after": _dates(decision, window)}
                            for key, window in plan.choices.items()
                        ],
                    }
                ]
                if plan.choices
                else []
            )
            conflicts.extend(
                {
                    "id": str(key),
                    "reason": "milestoneRequired",
                    "choices": [
                        {
                            "key": "milestone",
                            "after": _dates(decision, plan.windows[key]),
                        }
                    ],
                }
                for key in plan.proposed_milestones
                if key not in patch.milestones
            )
            versions.update(booking.versions)
            conflicts.extend(booking.conflicts)
            response: dict[str, object] = {
                "bookingChanges": [
                    {
                        "id": str(s.id),
                        "taskId": str(s.task),
                        "startAt": s.window.start.isoformat(),
                        "scheduledEndAt": s.window.end.isoformat(),
                    }
                    for s in booking.moves.values()
                ],
                "changes": changes,
                "expectedVersions": versions,
                "conflicts": conflicts,
            }
            if apply:
                if patch.milestones:
                    if not patch.milestones <= plan.proposed_milestones.keys():
                        fail_conflict("The required milestones changed; preview again")
                    decision.validate_values({"typeId": None}, "update")
                    await self._scope.require_many(
                        decision, tuple(patch.milestones), "update"
                    )
                if change.versions != versions:
                    fail_conflict("A related task changed; preview its schedule again")
                if conflicts:
                    fail_conflict("Choose how to fit the interval within the deadline")
                values = await self._apply_bookings(
                    actor, decision, booking, patch, zone
                )
                row = await self._scope.require(
                    decision, change.id, "update", lock=True
                )
                if plan.selected:
                    values.update(
                        startAt=encode(plan.selected.start),
                        scheduledEndAt=encode(plan.selected.end),
                    )
                saved = await self._commands.update(
                    actor,
                    "Task",
                    change.id,
                    RecordPatch(
                        row.version,
                        patch.model_revision,
                        values,
                        zone,
                        patch.title_locale,
                        patch.milestones,
                    ),
                )
                response["record"] = record_payload(saved)
            return response

        return await self._uow.execute(operation)

    async def _apply_bookings(
        self,
        actor: UUID,
        decision: RecordDecision,
        booking: BookingPlan,
        patch: RecordPatch,
        zone: str,
    ) -> dict[str, object]:
        for task, due in booking.due.items():
            current = await self._scope.require(decision, task, "update", lock=True)
            await self._commands.update(
                actor,
                "Task",
                task,
                RecordPatch(
                    current.version,
                    patch.model_revision,
                    {"dueAt": due.isoformat()},
                    zone,
                ),
            )
        # Move downstream bookings first so each intermediate dependency remains valid.
        for moved in reversed(booking.moves.values()):
            await self.bookings.move(actor, moved)
        for key, window in reversed(booking.trims.items()):
            current = await self._scope.require(decision, key, "update", lock=True)
            await self._commands.update(
                actor,
                "Task",
                key,
                RecordPatch(
                    current.version,
                    patch.model_revision,
                    {
                        "startAt": encode(window.start),
                        "scheduledEndAt": encode(window.end),
                    },
                    zone,
                ),
            )
        values = dict(patch.values)
        if booking.shortened:
            values["scheduledEndAt"] = encode(booking.edit.after.end)
            values.pop("duration", None)
        return values

    async def _project(
        self, decision: RecordDecision, preview: SchedulePreview
    ) -> tuple[dict[str, int], list[dict[str, object]]]:
        plan = preview.plan
        versions: dict[str, int] = {}
        changes: list[dict[str, object]] = []
        visible = await self._scope.visible_ids(decision, tuple(preview.rows))
        for i, before in preview.rows.items():
            if i not in visible:
                if i in plan.reasons:
                    fail_conflict("A restricted task is affected by this schedule")
                continue
            versions[str(i)] = before.version
            old = TaskWindow.read(before.values)
            if plan.windows[i] != old:
                changes.append(
                    {
                        "id": str(i),
                        **(
                            {"label": before.values["name"]}
                            if decision.field_readable("name")
                            else {}
                        ),
                        "version": before.version,
                        "before": _dates(decision, old),
                        "after": {
                            **_dates(decision, plan.windows[i]),
                            **(
                                {"typeId": plan.proposed_milestones[i]}
                                if i in plan.proposed_milestones
                                and decision.field_readable("typeId")
                                else {}
                            ),
                        },
                        "reason": plan.reasons.get(i, "direct"),
                    }
                )
        return versions, changes

    async def _preview(
        self,
        decision: RecordDecision,
        edit: ScheduleEdit,
        zone: str,
        change: TaskScheduleChange,
        *,
        apply: bool,
    ) -> tuple[SchedulePreview, BookingPlan]:
        try:
            actor = decision.actor_id
            if actor is None:
                raise AccessDeniedError
            data = await self._runtime.task_schedule_snapshot(edit.id, lock=apply)
            booking = await self.bookings.resolve(
                data,
                edit,
                BookingRequest(actor, change.bookings, change.parents, ZoneInfo(zone)),
            )
            if booking.trims:
                decision.validate_values(
                    {"startAt": None, "scheduledEndAt": None}, "update"
                )
                await self._scope.require_many(decision, tuple(booking.trims), "update")
            if booking.due:
                decision.validate_values({"dueAt": None}, "update")
                await self._scope.require_many(decision, tuple(booking.due), "update")
            if booking.conflicts and any(
                c.get("reason") == "bookingOverlap" for c in booking.conflicts
            ):
                # Only the edited dates are settled until a session choice is supplied.
                values = {
                    i: TaskWindow.read(row.values) for i, row in data.rows.items()
                }
                values[edit.id] = edit.after
                return SchedulePreview(
                    data.rows, SchedulePlan(values, {edit.id: "direct"}, {})
                ), booking
            return data.calculate(
                booking.edit, ZoneInfo(zone), booking.overrides
            ), booking
        except BlockedTaskDeadlineError as error:
            if (
                decision.field_readable("dueAt")
                and await self._scope.visible_ids(decision, tuple(error.ancestors))
                == error.ancestors
            ):
                fail_value(
                    f"Task {error.successor} cannot start after its deadline "
                    f"{encode(error.cap)}"
                )
            raise
