"""List-owned kanban definitions and independent task resource policies."""

from collections.abc import Callable
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import Field, model_validator

from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.fields.catalogue import DURATION_MAX_SECONDS
from mp_crm.pipelines.metadata import pipeline_from_options
from mp_crm.pipelines.models import (
    MAX_STAGES,
    MAX_TRANSITIONS,
    MIN_STAGES,
    Pipeline,
    PipelineModel,
    Stage,
    Transition,
    WipLimits,
)
from mp_crm.records.errors import fail_value

type TypeKey = Annotated[str, Field(pattern=r"^[a-z][a-z0-9_]{0,62}$")]
type Name = Annotated[str, Field(min_length=1, max_length=120)]


class ResourceModes(PipelineModel):
    person: Literal["none", "wip", "booking"] = "none"
    place: Literal["none", "booking"] = "none"
    equipment: Literal["none", "booking"] = "none"

    @property
    def uses_booking(self) -> bool:
        return "booking" in (self.person, self.place, self.equipment)


class TaskType(PipelineModel):
    id: TypeKey
    name: Name
    resource_modes: ResourceModes = Field(alias="resourceModes")
    is_milestone: bool = Field(default=False, alias="isMilestone")


def initial_types(caption: Callable[[str], str] | None = None) -> tuple[TaskType, ...]:
    def label(key: str) -> str:
        return caption(key) if caption is not None else ui_message("ru", key, {})

    return (
        TaskType(
            id="task",
            name=label("taskTypeTask"),
            resourceModes=ResourceModes(person="wip"),
        ),
        TaskType(
            id="event",
            name=label("taskTypeEvent"),
            resourceModes=ResourceModes(person="booking", place="booking"),
        ),
        TaskType(
            id="meeting",
            name=label("taskTypeMeeting"),
            resourceModes=ResourceModes(person="booking", place="booking"),
        ),
        TaskType(
            id="call",
            name=label("taskTypeCall"),
            resourceModes=ResourceModes(person="booking"),
        ),
        TaskType(
            id="milestone",
            name=label("taskTypeMilestone"),
            resourceModes=ResourceModes(),
            isMilestone=True,
        ),
    )


class TaskTypeChange(PipelineModel):
    expected_revision: int = Field(ge=0, alias="expectedRevision")
    name: Name
    copy_from: TypeKey | None = Field(default=None, alias="copyFrom")
    resource_modes: ResourceModes | None = Field(default=None, alias="resourceModes")

    is_milestone: bool | None = Field(default=None, alias="isMilestone")

    def apply(self, key: str, types: tuple[TaskType, ...]) -> tuple[TaskType, ...]:
        by_id = {item.id: item for item in types}
        modes = self.resource_modes
        milestone = self.is_milestone
        if self.copy_from is not None:
            if (
                self.copy_from not in by_id
                or key in by_id
                or modes is not None
                or milestone is not None
            ):
                fail_value("Copy a known task type to a new identity")
            modes = by_id[self.copy_from].resource_modes
            milestone = by_id[self.copy_from].is_milestone
        if modes is None:
            fail_value("Provide resource modes or a source type")
        if milestone is None:
            milestone = key in by_id and by_id[key].is_milestone
        by_id[key] = TaskType(
            id=key, name=self.name, resourceModes=modes, isMilestone=milestone
        )
        return tuple(by_id.values())


class BoardAggregate(WipLimits):
    auto_type_ids: tuple[TypeKey, ...] = Field(default=(), alias="autoTypeIds")
    default_child_type_id: TypeKey | None = Field(
        default=None, alias="defaultChildTypeId"
    )
    auto_resource_ids: tuple[UUID, ...] = Field(
        default=(), alias="autoResourceIds", max_length=100
    )
    calendar_duration_minutes: int = Field(
        default=30, alias="calendarDurationMinutes", ge=1, le=DURATION_MAX_SECONDS // 60
    )
    aggregate_field: str | None = Field(
        default=None, alias="aggregateField", pattern=r"^[a-z][a-zA-Z0-9]{0,62}$"
    )
    aggregate_operation: Literal["sum", "avg", "min", "max", "count"] = Field(
        default="sum", alias="aggregateOperation"
    )


class BoardRules(BoardAggregate):
    allowed_type_ids: tuple[TypeKey, ...] = Field(alias="allowedTypeIds", min_length=1)
    entry_stage_ids: tuple[UUID, ...] = Field(alias="entryStageIds", min_length=1)
    default_stage_id: UUID = Field(alias="defaultStageId")


class TaskBoard(BoardRules):
    id: UUID
    key: TypeKey
    name: Name
    stages: tuple[Stage, ...]
    transitions: tuple[Transition, ...]

    @property
    def start(self) -> Stage:
        return next(stage for stage in self.stages if stage.role == "start")

    def pipeline(self) -> Pipeline:
        return Pipeline(
            id=self.id,
            isDefault=True,
            wipLimit=self.wip_limit,
            wipLimitPerPerformer=self.wip_limit_per_performer,
            key=self.key,
            name=self.name,
            stages=self.stages,
            transitions=self.transitions,
        )

    @model_validator(mode="after")
    def entry_rules(self) -> Self:
        self.pipeline()
        entries = set(self.entry_stage_ids)
        if (
            self.default_stage_id not in entries
            or not entries <= {stage.id for stage in self.stages}
            or len(entries) != len(self.entry_stage_ids)
        ):
            fail_value("Choose unique board entry stages and one default entry")
        if len(self.allowed_type_ids) != len(set(self.allowed_type_ids)):
            fail_value("Allowed task types must be unique")
        return self


class BoardDraft(BoardAggregate):
    id: UUID
    key: TypeKey
    name: Name
    allowed_type_ids: tuple[TypeKey, ...] = Field(alias="allowedTypeIds", min_length=1)
    stages: tuple[Stage, ...] | None = Field(
        default=None, min_length=MIN_STAGES, max_length=MAX_STAGES
    )
    transitions: tuple[Transition, ...] | None = Field(
        default=None, max_length=MAX_TRANSITIONS
    )
    entry_stage_ids: tuple[UUID, ...] | None = Field(
        default=None, alias="entryStageIds", min_length=1
    )
    default_stage_id: UUID | None = Field(default=None, alias="defaultStageId")

    def build(self, caption: Callable[[str], str] | None = None) -> TaskBoard:
        if (self.stages is None) != (self.transitions is None):
            fail_value("Supply the complete board graph")
        graph = (
            pipeline_from_options([], caption)
            if self.stages is None or self.transitions is None
            else Pipeline(
                key=self.key,
                name=self.name,
                stages=self.stages,
                transitions=self.transitions,
            )
        )
        entries = (
            self.entry_stage_ids
            if self.entry_stage_ids is not None
            else (graph.start.id,)
        )
        return TaskBoard(
            autoTypeIds=self.auto_type_ids,
            defaultChildTypeId=self.default_child_type_id,
            wipLimit=self.wip_limit,
            wipLimitPerPerformer=self.wip_limit_per_performer,
            calendarDurationMinutes=self.calendar_duration_minutes,
            autoResourceIds=self.auto_resource_ids,
            aggregateField=self.aggregate_field,
            aggregateOperation=self.aggregate_operation,
            id=self.id,
            key=self.key,
            name=self.name,
            stages=graph.stages,
            transitions=graph.transitions,
            allowedTypeIds=self.allowed_type_ids,
            entryStageIds=entries,
            defaultStageId=self.default_stage_id or graph.start.id,
        )


class CrmListOptions(PipelineModel):
    subtask_depth: int = Field(default=4, alias="subtaskDepth", ge=1, le=32)
    manual_booking: bool | None = Field(default=None, alias="manualBooking")


class BoardChange(PipelineModel):
    expected_revision: int = Field(ge=0, alias="expectedRevision")
    boards: tuple[BoardDraft, ...] = Field(max_length=100)

    auto_schedule_parents: bool = Field(
        default=False, alias="autoScheduleParents", strict=True
    )
    crm_options: CrmListOptions | None = Field(default=None, alias="crmOptions")
    list_default_child_type_id: TypeKey | None = Field(
        default=None, alias="listDefaultChildTypeId"
    )
    list_resource_ids: tuple[UUID, ...] = Field(
        default=(), alias="listResourceIds", max_length=100
    )
    list_allowed_type_ids: tuple[TypeKey, ...] | None = Field(
        default=None, alias="listAllowedTypeIds", min_length=1
    )

    def configured(
        self,
        types: tuple[TaskType, ...],
        list_types: tuple[str, ...] | None = None,
        caption: Callable[[str], str] | None = None,
    ) -> tuple[TaskBoard, ...]:
        boards = tuple(item.build(caption) for item in self.boards)
        if len({item.id for item in boards}) != len(boards) or len(
            {item.key for item in boards}
        ) != len(boards):
            fail_value("Board identities and keys must be unique within a list")
        known = {item.id for item in types}
        if list_types is not None:
            if len(set(list_types)) != len(list_types) or not set(list_types) <= known:
                fail_value("Выберите уникальные типы задач из каталога")
            known = set(list_types)
        if any(not set(item.allowed_type_ids) <= known for item in boards):
            fail_value("Типы задач доски должны входить в допустимые типы списка")
        if (
            self.list_default_child_type_id is not None
            and self.list_default_child_type_id not in known
        ):
            fail_value("Тип подзадачи должен быть разрешён в списке")
        routed: set[str] = set()
        for board in boards:
            if (
                board.default_child_type_id is not None
                and board.default_child_type_id not in known
            ):
                fail_value("Тип подзадачи доски должен быть разрешён в списке")
            for type_id in board.auto_type_ids:
                if type_id not in board.allowed_type_ids or type_id in routed:
                    fail_value(
                        "Каждому типу можно назначить одну доску, допускающую этот тип"
                    )
                routed.add(type_id)
        return boards


class TypeCatalog(PipelineModel):
    revision: int
    types: tuple[TaskType, ...]


class BoardCatalog(PipelineModel):
    auto_schedule_parents: bool = Field(
        default=False, alias="autoScheduleParents", strict=True
    )
    crm_options: CrmListOptions | None = Field(default=None, alias="crmOptions")
    list_default_child_type_id: TypeKey | None = Field(
        default=None, alias="listDefaultChildTypeId"
    )
    list_resource_ids: tuple[UUID, ...] = Field(
        default=(), alias="listResourceIds", max_length=100
    )
    list_allowed_type_ids: tuple[TypeKey, ...] | None = Field(
        default=None, alias="listAllowedTypeIds"
    )
    revision: int
    boards: tuple[TaskBoard, ...]
    types_revision: int = Field(alias="typesRevision")
    types: tuple[TaskType, ...]
    can_configure: bool = Field(alias="canConfigure")
