"""Pipeline cohorts use entry timestamps in a half-open UTC interval."""

from datetime import UTC, datetime
from typing import Literal, Self
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from mp_crm.records.errors import fail_value


class PipelineMetricSpec(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, frozen=True)
    operation: Literal["stage_duration_total", "stage_duration_avg", "transition_count"]
    pipeline_id: UUID = Field(alias="pipelineId")
    stage_id: UUID | None = Field(default=None, alias="stageId")
    from_at: datetime | None = Field(default=None, alias="from")
    to_at: datetime | None = Field(default=None, alias="to")
    group_by_stage: bool = Field(default=False, alias="groupByStage")

    @field_validator("from_at", "to_at")
    @classmethod
    def utc_bound(cls, value: datetime | None) -> datetime | None:
        if value is not None and value.tzinfo is None:
            fail_value("Pipeline cohort bounds require an explicit time zone")
        return value.astimezone(UTC) if value is not None else None

    @model_validator(mode="after")
    def interval(self) -> Self:
        if self.from_at and self.to_at and self.from_at >= self.to_at:
            fail_value("Pipeline cohort start must precede its exclusive end")
        return self


def pipeline_snapshot() -> datetime:
    return datetime.now(UTC)
