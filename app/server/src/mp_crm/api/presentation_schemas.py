"""Operation DTOs for generic presentations; no per-entity field duplication."""

from typing import Annotated, Literal

from pydantic import Field, JsonValue, model_validator

from mp_crm.api.access_schemas import (
    PlacementRequest,
    RecordCreationRequest,
    SearchRequest,
    TaskWorkspaceRequest,
    VersionRequest,
)
from mp_crm.api.auth_schemas import CommandModel
from mp_crm.api.payload_reuse_schemas import KnownRecordsRequest


class KanbanBoardRequest(SearchRequest):
    task_workspace: TaskWorkspaceRequest | None = Field(
        default=None, alias="taskWorkspace"
    )
    known_records: KnownRecordsRequest | None = Field(
        default=None, alias="knownRecords"
    )
    sort_field: str | None = Field(
        default=None, alias="sortField", min_length=1, max_length=63
    )
    sort_direction: Literal["asc", "desc"] = Field(default="asc", alias="sortDirection")

    @model_validator(mode="after")
    def explicit_sort(self) -> KanbanBoardRequest:
        if self.sort_field is None and self.sort_direction != "asc":
            message = "sortDirection must be 'asc' when sortField is omitted"
            raise ValueError(message)
        return self


class KanbanCardsRequest(KanbanBoardRequest):
    option: str | None = Field(default=None, alias="optionKey", max_length=120)
    limit: int = Field(default=50, ge=1, le=100)
    offset: int = Field(default=0, ge=0)


class KanbanMoveRequest(VersionRequest):
    transition_inputs: dict[str, JsonValue] = Field(
        default_factory=dict, alias="transitionInputs"
    )
    record_id: str = Field(
        alias="recordId",
        pattern=r"^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$",
    )
    option: str = Field(alias="optionKey", pattern=r"^[a-z][a-z0-9_]{0,62}$")
    expected_board_revision: int = Field(alias="expectedBoardRevision", gt=0)
    placement: PlacementRequest = Field(default_factory=PlacementRequest)


class KanbanCreateRequest(RecordCreationRequest):
    option: str = Field(alias="optionKey", pattern=r"^[a-z][a-z0-9_]{0,62}$")


class CalendarMappingRequest(CommandModel):
    enabled: Literal[True] = True
    point: bool = False
    start_field: str = Field(alias="startField", min_length=1, max_length=63)
    end_field: str | None = Field(default=None, alias="endField", max_length=63)
    duration_field: str | None = Field(
        default=None, alias="durationField", max_length=63
    )
    all_day_field: str | None = Field(default=None, alias="allDayField", max_length=63)
    color_field: str | None = Field(default=None, alias="colorField", max_length=63)
    default_view: Literal["week", "month", "day", "list"] = Field(
        default="week", alias="defaultView"
    )
    start_hour: int = Field(default=8, alias="startHour", ge=0, le=23)
    end_hour: int = Field(default=24, alias="endHour", ge=1, le=24)

    def command(self) -> dict[str, object]:
        return self.model_dump(by_alias=True, exclude_none=True)


class CalendarRequest(SearchRequest):
    fields: list[Annotated[str, Field(min_length=1, max_length=63)]] = Field(
        default_factory=list, max_length=100
    )
    mapping: CalendarMappingRequest | None = None
    known_records: KnownRecordsRequest | None = Field(
        default=None, alias="knownRecords"
    )
    start: str = Field(min_length=1, max_length=40)
    end_exclusive: str = Field(alias="endExclusive", min_length=1, max_length=40)
    timezone: str = Field(default="UTC", alias="timeZone", min_length=1, max_length=100)


class RescheduleRequest(VersionRequest):
    mapping: CalendarMappingRequest | None = None
    start: str = Field(min_length=1, max_length=40)
    end_exclusive: str = Field(alias="endExclusive", min_length=1, max_length=40)
    all_day: bool | None = Field(default=None, alias="allDay")
    time_zone: str = Field(
        default="UTC", alias="timeZone", min_length=1, max_length=100
    )


class PreferencesRequest(CommandModel):
    expected_version: int = Field(alias="expectedVersion", ge=0)
    values: dict[str, JsonValue]
