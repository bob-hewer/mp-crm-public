"""Preserve bookings during workflow updates and resume unresolved choices in HiL."""

from dataclasses import dataclass, replace
from datetime import datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, Field, JsonValue

from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.access.task_schedules import TaskScheduleChange, TaskSchedules
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.execution.user_notifications import IUserNotificationRepository
from mp_crm.core.workflows.human_models import HumanField, HumanSpec
from mp_crm.core.workflows.record_effects import JSON_VALUE, RecordStep
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.task_moves import WorkflowTaskConflict
from mp_crm.records.booking_schedule import BookingChoice
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.task_deadline import SCHEDULE_FIELDS

# Earlier pending forms submitted these captions as reply values.
_SCHEDULE_CHOICES = {
    "shortenPredecessor": (
        "workflowScheduleKeepBooking",
        "Сохранить бронь и сократить предшественника",
    ),
    "extendDeadline": ("workflowScheduleExtendDeadline", "Расширить дедлайн"),
    "milestone": ("recordsConvertToMilestone", "Преобразовать в веху"),
    "shorten": ("workflowScheduleShortenInterval", "Сократить интервал"),
    "move": ("recordsShiftInterval", "Перенести интервал"),
}


def schedule_update(arguments: dict[str, JsonValue]) -> bool:
    values = arguments.get("values")
    return (
        arguments.get("objectKey") == "Task"
        and isinstance(values, dict)
        and bool(values.keys() & SCHEDULE_FIELDS)
    )


class Resolution(BaseModel):
    key: str
    after: dict[str, JsonValue]


class ScheduleConflict(BaseModel):
    id: UUID
    reason: Literal[
        "bookingOverlap",
        "parentDeadline",
        "deadlineInsideInterval",
        "milestoneRequired",
    ]
    choices: list[Resolution]

    @property
    def field(self) -> str:
        return self.reason + self.id.hex

    def options(self) -> dict[str, Resolution]:
        return {
            str(choice.after["startAt"])
            if choice.key == "moveBooking"
            else choice.key: choice
            for choice in self.choices
        }

    def option_labels(self) -> dict[str, str]:
        return {
            choice.key: _SCHEDULE_CHOICES[choice.key][0]
            for choice in self.choices
            if choice.key != "moveBooking"
        }

    def resolve_choice(self, reply: JsonValue) -> Resolution | None:
        if not isinstance(reply, str):
            return None
        for value, choice in self.options().items():
            if value == reply or (
                choice.key != "moveBooking"
                and _SCHEDULE_CHOICES[choice.key][1] == reply
            ):
                return choice
        return None


class WorkflowPreview(BaseModel):
    conflicts: list[ScheduleConflict]
    versions: dict[str, int] = Field(alias="expectedVersions")


@dataclass(frozen=True, slots=True)
class PreparedTaskSchedule:
    change: TaskScheduleChange
    recipient: UUID
    other: dict[str, JsonValue]
    shortened: bool


class WorkflowTaskSchedules:
    def __init__(
        self,
        schedules: TaskSchedules,
        queries: AuthorizedRecordQueries,
        commands: AuthorizedRecordCommands,
        notifications: IUserNotificationRepository,
        outputs: WorkflowRecordOutputs,
    ) -> None:
        self.schedules, self.queries, self.commands, self.notifications = (
            schedules,
            queries,
            commands,
            notifications,
        )
        self.outputs = outputs

    async def execute(
        self,
        actor: UUID,
        step: RecordStep,
        reply: dict[str, JsonValue],
        operation_key: str,
    ) -> JsonValue | WorkflowTaskConflict:
        prepared = await self.prepare(actor, step, reply)
        if isinstance(prepared, WorkflowTaskConflict):
            return prepared
        return await self.apply(actor, prepared, operation_key)

    async def prepare(
        self,
        actor: UUID,
        step: RecordStep,
        reply: dict[str, JsonValue],
    ) -> PreparedTaskSchedule | WorkflowTaskConflict:
        if step.record_id is None:
            fail_value("A workflow schedule change requires a task")
        row = await self.queries.get(actor, "Task", step.record_id)
        if step.expected_version is not None and row.version != step.expected_version:
            fail_conflict("The scheduled task changed before the workflow update")
        fields = {k: v for k, v in step.values.items() if k in SCHEDULE_FIELDS}
        other = {k: v for k, v in step.values.items() if k not in SCHEDULE_FIELDS}
        change = TaskScheduleChange(
            row.id,
            RecordPatch(row.version, row.model_revision, dict(fields), step.time_zone),
            None,
            {},
        )
        recipient = (
            await self.schedules.bookings.store.linked("Task", "assignee", row.id)
            or row.created_by
            or actor
        )
        shortened = False
        while True:
            preview = WorkflowPreview.model_validate(
                await self.schedules.schedule(actor, change, apply=False)
            )
            if not preview.conflicts:
                break
            keep = [
                (conflict, option)
                for conflict in preview.conflicts
                for option in conflict.choices
                if option.key == "shortenPredecessor"
            ]
            if keep:
                conflict, option = min(
                    keep, key=lambda item: str(item[1].after["scheduledEndAt"])
                )
                change = self._select(change, conflict, option)
                shortened = True
                continue
            change, missing = self._answers(change, preview.conflicts, reply)
            if missing:
                key = "workflowScheduleConflictTitle"
                return WorkflowTaskConflict(
                    HumanSpec(
                        title=ui_message("ru", key, {}),
                        titleKey=key,
                        assigneeId=recipient,
                        fields=tuple(missing),
                    )
                )
        return PreparedTaskSchedule(
            replace(change, versions=preview.versions), recipient, other, shortened
        )

    async def apply(
        self, actor: UUID, prepared: PreparedTaskSchedule, operation_key: str
    ) -> JsonValue:
        change = prepared.change
        await self.schedules.schedule(actor, change, apply=True)
        current = await self.queries.get(actor, "Task", change.id)
        if prepared.other:
            current = await self.commands.update(
                actor,
                "Task",
                change.id,
                RecordPatch(
                    current.version,
                    current.model_revision,
                    dict(prepared.other),
                    change.patch.time_zone,
                ),
            )
        if prepared.shortened:
            await self.notifications.deliver(
                prepared.recipient,
                "resource_conflict",
                operation_key,
                {"taskId": str(change.id), "reason": "shortenedForBooking"},
            )
        return JSON_VALUE.validate_python(await self.outputs.projected(actor, current))

    def _answers(
        self,
        change: TaskScheduleChange,
        conflicts: list[ScheduleConflict],
        reply: dict[str, JsonValue],
    ) -> tuple[TaskScheduleChange, list[HumanField]]:
        missing: list[HumanField] = []
        for conflict in conflicts:
            resolution = self._answer(conflict, reply)
            if isinstance(resolution, HumanField):
                missing.append(resolution)
            else:
                change = self._select(change, conflict, resolution)
        return change, missing

    @staticmethod
    def _answer(
        conflict: ScheduleConflict, reply: dict[str, JsonValue]
    ) -> HumanField | Resolution:
        selected = conflict.resolve_choice(reply.get(conflict.field))
        if selected:
            return selected
        options = tuple(conflict.options())
        key = "workflowScheduleChooseChange" if options else "workflowScheduleFreeTime"
        return HumanField(
            key=conflict.field,
            label=ui_message("ru", key, {}),
            labelKey=key,
            kind="choice",
            options=options or ("retry",),
            optionLabelKeys=conflict.option_labels()
            if options
            else {"retry": "workflowScheduleRetry"},
        )

    @staticmethod
    def _select(
        change: TaskScheduleChange, conflict: ScheduleConflict, choice: Resolution
    ) -> TaskScheduleChange:
        if choice.key == "moveBooking":
            value = BookingChoice(
                action="moveBooking",
                startAt=datetime.fromisoformat(str(choice.after["startAt"])),
            )
            return replace(change, bookings={**change.bookings, conflict.id: value})
        if choice.key == "shortenPredecessor":
            return replace(
                change,
                bookings={
                    **change.bookings,
                    conflict.id: BookingChoice(action="shortenPredecessor"),
                },
            )
        if choice.key == "extendDeadline":
            return replace(change, parents=change.parents | {conflict.id})
        if choice.key == "milestone":
            return replace(
                change,
                patch=replace(
                    change.patch, milestones=change.patch.milestones | {conflict.id}
                ),
            )
        return replace(change, choice="shorten" if choice.key == "shorten" else "move")
