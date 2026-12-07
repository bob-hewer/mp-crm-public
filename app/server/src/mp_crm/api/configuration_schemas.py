"Strict transport envelopes; entity fields are parsed by the shared metadata kernel."

from typing import Literal
from uuid import UUID

from pydantic import Field, JsonValue

from mp_crm.api.auth_schemas import CommandModel


class LayoutFieldRequest(CommandModel):
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    field_key: str = Field(alias="fieldKey", min_length=1, max_length=63)


class BundleRequest(CommandModel):
    bundle: dict[str, JsonValue]
    layout_fields: list[LayoutFieldRequest] = Field(
        default_factory=list[LayoutFieldRequest], alias="layoutFields", max_length=100
    )
    confirmed_field_ids: list[UUID] = Field(
        default_factory=list[UUID], alias="confirmedFieldIds", max_length=100
    )

    @property
    def added_fields(self) -> frozenset[tuple[str, str]]:
        return frozenset(
            (field.object_key, field.field_key) for field in self.layout_fields
        )


class TableColoringRequest(CommandModel):
    expected_revision: str = Field(alias="expectedRevision", pattern=r"^[a-f0-9]{64}$")
    coloring: JsonValue


class ResourceChangesRequest(CommandModel):
    expected_revision: str = Field(alias="expectedRevision", pattern=r"^[a-f0-9]{64}$")
    changes: dict[str, JsonValue] = Field(min_length=1)
    layout_fields: list[LayoutFieldRequest] = Field(
        default_factory=list[LayoutFieldRequest], alias="layoutFields", max_length=100
    )


class PublishBundleRequest(BundleRequest):
    expected_revision: str = Field(alias="expectedRevision", pattern=r"^[a-f0-9]{64}$")
    expected_source_digest: str = Field(
        alias="expectedSourceDigest", pattern=r"^[a-f0-9]{64}$"
    )


class ViewFieldOptionsRequest(CommandModel):
    entity: dict[str, JsonValue]
    catalogs: list[dict[str, JsonValue]] | None = Field(default=None, max_length=100)


class KanbanFieldOptions(CommandModel):
    status_field: list[str] = Field(alias="statusField")


class CalendarFieldOptions(CommandModel):
    start_field: list[str] = Field(alias="startField")
    end_field: list[str] = Field(alias="endField")
    duration_field: list[str] = Field(alias="durationField")
    all_day_field: list[str] = Field(alias="allDayField")
    color_field: list[str] = Field(alias="colorField")


class ViewFieldOptionsResponse(CommandModel):
    kanban: KanbanFieldOptions
    calendar: CalendarFieldOptions


class LifecycleRequest(CommandModel):
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    kind: Literal["object", "field", "relation"]
    key: str = Field(min_length=1, max_length=63)
    operation: Literal["archive", "restore", "soft", "hard"]
    expected_revision: str = Field(alias="expectedRevision", pattern=r"^[a-f0-9]{64}$")
    confirmation: str = Field(default="", max_length=63)
