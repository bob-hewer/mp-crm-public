"""Transition constraints belonging to one directed Task predecessor edge."""

from typing import Self
from uuid import UUID

from pydantic import Field, model_validator

from mp_crm.pipelines.models import MAX_STAGES, PipelineModel
from mp_crm.records.errors import fail_value


class PredecessorStageRule(PipelineModel):
    predecessor_stage_id: UUID = Field(alias="predecessorStageId")
    successor_board_id: UUID = Field(alias="successorBoardId")
    allowed_stage_ids: tuple[UUID, ...] = Field(
        alias="allowedStageIds", max_length=MAX_STAGES
    )


class DependencyRules(PipelineModel):
    block_completion: bool = Field(default=True, alias="blockCompletion", strict=True)
    stage_rules: tuple[PredecessorStageRule, ...] = Field(
        default=(), alias="stageRules", max_length=MAX_STAGES
    )

    @model_validator(mode="after")
    def unique_stages(self) -> Self:
        keys = {
            (rule.predecessor_stage_id, rule.successor_board_id)
            for rule in self.stage_rules
        }
        if len(keys) != len(self.stage_rules) or any(
            len(set(rule.allowed_stage_ids)) != len(rule.allowed_stage_ids)
            for rule in self.stage_rules
        ):
            fail_value("Each stage pair and allowed destination must be unique")
        return self

    def require_transition(
        self, previous_stage: object, board: object, stage: object
    ) -> None:
        for rule in self.stage_rules:
            if (
                str(rule.predecessor_stage_id) == previous_stage
                and str(rule.successor_board_id) == board
                and stage not in {str(key) for key in rule.allowed_stage_ids}
            ):
                fail_value("The predecessor stage blocks this transition")
