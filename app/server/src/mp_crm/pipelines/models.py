"""Stable pipeline identities and portable inline stage-value definitions."""

from copy import deepcopy
from typing import Annotated, Literal, Self
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, Field, JsonValue, model_validator

from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import fail_value

MIN_STAGES = 3
MAX_STAGES = 100
LEGACY_MAX_TRANSITIONS = 300
MAX_TRANSITIONS = LEGACY_MAX_TRANSITIONS + 2
PIPELINE_ACTION_LABELS = {
    "success_label": "pipelinesCompleteAction",
    "failure_label": "pipelinesCancelAction",
    "reopen_label": "pipelinesReopenAction",
}


class PipelineModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, populate_by_name=True)


class ColumnPosition(PipelineModel):
    anchor: str = Field(min_length=1, max_length=63)
    side: Literal["left", "right"]


class Position(PipelineModel):
    x: float = Field(default=0, allow_inf_nan=False)
    y: float = Field(default=0, allow_inf_nan=False)


class SetEffect(PipelineModel):
    field: str = Field(pattern=r"^[a-z][A-Za-z0-9]{0,62}$")
    kind: Literal["set"] = "set"
    value: JsonValue


class ClearEffect(PipelineModel):
    field: str = Field(pattern=r"^[a-z][A-Za-z0-9]{0,62}$")
    kind: Literal["clear"] = "clear"


class NowEffect(PipelineModel):
    field: str = Field(pattern=r"^[a-z][A-Za-z0-9]{0,62}$")
    kind: Literal["now"] = "now"


class ActorEffect(PipelineModel):
    field: str = Field(pattern=r"^[a-z][A-Za-z0-9]{0,62}$")
    kind: Literal["actor"] = "actor"


type Effect = Annotated[
    SetEffect | ClearEffect | NowEffect | ActorEffect, Field(discriminator="kind")
]


class Requirements(PipelineModel):
    required_fields: tuple[str, ...] = Field(default=(), alias="requiredFields")
    conditions: list[dict[str, object]] | None = None
    workflow_ids: tuple[UUID, ...] = Field(default=(), alias="workflowIds")
    effects: tuple[Effect, ...] = Field(default=(), max_length=30)

    @model_validator(mode="after")
    def effect_targets(self) -> Self:
        if len({effect.field for effect in self.effects}) != len(self.effects):
            fail_value("Effect fields must be unique within one stage or transition")
        return self


class WipLimits(PipelineModel):
    wip_limit: int | None = Field(default=None, alias="wipLimit", ge=1, strict=True)
    wip_limit_per_performer: int | None = Field(
        default=None, alias="wipLimitPerPerformer", ge=1, strict=True
    )


class Stage(Requirements, WipLimits):
    counts_toward_board_wip: bool = Field(default=False, alias="countsTowardBoardWip")
    counts_toward_wip: bool = Field(default=False, alias="countsTowardWip")
    exit_required_fields: tuple[str, ...] = Field(
        default=(), alias="exitRequiredFields"
    )
    exit_workflow_ids: tuple[UUID, ...] = Field(default=(), alias="exitWorkflowIds")

    @property
    def exit_requirements(self) -> Requirements:
        return Requirements(
            requiredFields=self.exit_required_fields,
            workflowIds=self.exit_workflow_ids,
        )

    id: UUID = Field(default_factory=uuid4)
    key: str = Field(pattern=r"^[a-z][a-z0-9_]{0,62}$")
    label: str = Field(min_length=1, max_length=120)
    color: str = Field(default="#607d8b", pattern=r"^#[0-9a-fA-F]{6}$")
    order: int = 0
    role: Literal["start", "normal", "success", "failure"] = "normal"
    position: Position = Field(default_factory=Position)


class Transition(Requirements):
    id: UUID = Field(default_factory=uuid4)
    name: str = Field(min_length=1, max_length=120)
    from_stage_id: UUID = Field(alias="fromStageId")
    to_stage_id: UUID = Field(alias="toStageId")
    active: bool = True


class Pipeline(WipLimits):
    id: UUID = Field(default_factory=uuid4)
    key: str = Field(pattern=r"^[a-z][a-z0-9_]{0,62}$")
    name: str = Field(min_length=1, max_length=120)
    active: bool = True
    is_default: bool = Field(default=False, alias="isDefault")
    success_label: str = Field(
        default_factory=lambda: ui_message(
            "ru", PIPELINE_ACTION_LABELS["success_label"], {}
        ),
        alias="successLabel",
        min_length=1,
        max_length=120,
    )
    failure_label: str = Field(
        default_factory=lambda: ui_message(
            "ru", PIPELINE_ACTION_LABELS["failure_label"], {}
        ),
        alias="failureLabel",
        min_length=1,
        max_length=120,
    )
    reopen_label: str = Field(
        default_factory=lambda: ui_message(
            "ru", PIPELINE_ACTION_LABELS["reopen_label"], {}
        ),
        alias="reopenLabel",
        min_length=1,
        max_length=120,
    )
    stages: tuple[Stage, ...] = Field(min_length=MIN_STAGES, max_length=MAX_STAGES)
    transitions: tuple[Transition, ...] = Field(max_length=MAX_TRANSITIONS)
    protected_stage_ids: tuple[UUID, ...] = Field(default=(), alias="protectedStageIds")

    @model_validator(mode="after")
    def graph(self) -> Self:
        ids = {stage.id for stage in self.stages}
        if len(ids) != len(self.stages) or len(
            {stage.key for stage in self.stages}
        ) != len(ids):
            fail_value("Stage identities and keys must be unique")
        for role in ("start", "success", "failure"):
            if sum(stage.role == role for stage in self.stages) != 1:
                fail_value(f"A pipeline needs exactly one {role} stage")
        if len({item.id for item in self.transitions}) != len(self.transitions):
            fail_value("Transition identities must be unique")
        pairs: set[tuple[UUID, UUID]] = set()
        for item in self.transitions:
            pair = (item.from_stage_id, item.to_stage_id)
            if not set(pair) <= ids or pair[0] == pair[1] or pair in pairs:
                fail_value(
                    "Transitions require unique distinct stages in this pipeline"
                )
            if any(
                stage.id == pair[0] and stage.role in {"success", "failure"}
                for stage in self.stages
            ):
                fail_value("Final stages cannot have outgoing transitions")
            pairs.add(pair)
        self._final_paths()
        return self

    def _final_paths(self) -> None:
        reachable = {self.start.id}
        while True:
            expanded = reachable | {
                item.to_stage_id
                for item in self.transitions
                if item.active and item.from_stage_id in reachable
            }
            if expanded == reachable:
                break
            reachable = expanded
        for stage in self.stages:
            if stage.role in {"success", "failure"} and stage.id not in reachable:
                fail_value(
                    "Both final stages need an active path from the starting stage"
                )

    @property
    def start(self) -> Stage:
        return next(stage for stage in self.stages if stage.role == "start")

    def stage(self, key: str) -> Stage:
        for stage in self.stages:
            if stage.key == key:
                return stage
        fail_value("Stage does not belong to the selected pipeline")
        raise AssertionError


class PipelineConfiguration(PipelineModel):
    status_field: str = Field(default="status", alias="statusField")
    pipeline_field: str = Field(default="pipeline", alias="pipelineField")
    entered_at_field: str = Field(default="stageEnteredAt", alias="enteredAtField")
    duration_field: str = Field(default="stageDuration", alias="durationField")
    pipelines: tuple[Pipeline, ...] = Field(default=(), max_length=30)

    @model_validator(mode="after")
    def models(self) -> Self:
        if self.pipelines:
            if len({item.id for item in self.pipelines}) != len(self.pipelines) or len(
                {item.key for item in self.pipelines}
            ) != len(self.pipelines):
                fail_value("Pipeline identities and keys must be unique")
            if (
                self.enabled
                and sum(item.is_default and item.active for item in self.pipelines) != 1
            ):
                fail_value("Choose exactly one active default pipeline")
            ids = [stage.id for item in self.pipelines for stage in item.stages]
            if len(set(ids)) != len(ids):
                fail_value("Stage identities cannot be shared across pipelines")
        return self

    @property
    def enabled(self) -> bool:
        return any(item.active for item in self.pipelines)

    @property
    def default(self) -> Pipeline:
        if self.enabled:
            return next(
                item for item in self.pipelines if item.active and item.is_default
            )
        return next(
            (item for item in self.pipelines if item.is_default), self.pipelines[0]
        )

    def selected(self, value: object) -> Pipeline:
        for item in self.pipelines:
            if str(item.id) == value:
                return item
        fail_value("Selected pipeline does not exist")
        raise AssertionError


def stored_configuration(value: object) -> PipelineConfiguration:
    """Read upgrade only: old final outgoing edges are retired, never imported."""
    if not is_string_object(value):
        return PipelineConfiguration.model_validate(value)
    raw = deepcopy(value)
    models = raw.get("pipelines")
    if is_object_array(models):
        for model in models:
            if not is_string_object(model):
                continue
            stages, transitions = model.get("stages"), model.get("transitions")
            if not is_object_array(stages) or not is_object_array(transitions):
                continue
            finals = {
                str(stage["id"])
                for stage in stages
                if is_string_object(stage)
                and stage.get("role") in {"success", "failure"}
                and "id" in stage
            }
            model["transitions"] = [
                edge
                for edge in transitions
                if not is_string_object(edge)
                or str(edge.get("fromStageId", edge.get("from_stage_id"))) not in finals
            ]
    return PipelineConfiguration.model_validate(raw)
