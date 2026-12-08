"""Typed operation contracts; Group and Role fields remain generic values."""

from dataclasses import replace
from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import BaseModel, Field, JsonValue, model_validator

from mp_crm.api.auth_schemas import CommandModel, HydratedRecordResponse, NewRecordId
from mp_crm.api.payload_reuse_schemas import KnownRecordsRequest
from mp_crm.core.access.models import (
    BindingState,
    Permission,
    PolicyChange,
    PolicyState,
    RecordPage,
    RecordQuery,
    TaskWorkspaceQuery,
)
from mp_crm.core.access.record_requests import RelatedDraft
from mp_crm.core.access.relation_hydration import RelationHydration
from mp_crm.presentation.kanban_order import Placement
from mp_crm.records.resource_booking import ReservationChange
from mp_crm.records.task_recurrence import TaskRecurrence
from mp_crm.records.task_reminders import ReminderRules


class ValuesRequest(CommandModel):
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    values: dict[str, JsonValue]
    title_locale: str = Field(
        default="en",
        alias="titleLocale",
        pattern=r"^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$",
    )
    time_zone: str = Field(
        default="UTC", alias="timeZone", min_length=1, max_length=100
    )


class RelatedDraftRequest(CommandModel):
    field_key: str = Field(alias="fieldKey", min_length=1, max_length=63)
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    record_id: NewRecordId = Field(alias="recordId")
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    values: dict[str, JsonValue]

    def command(self) -> RelatedDraft:
        return RelatedDraft(
            self.field_key,
            self.object_key,
            self.record_id,
            self.model_revision,
            dict(self.values),
        )


class RecordCreationRequest(ValuesRequest):
    related_drafts: list[RelatedDraftRequest] = Field(
        default_factory=list[RelatedDraftRequest], alias="relatedDrafts", max_length=50
    )
    record_id: NewRecordId | None = Field(default=None, alias="recordId")


class CreateRecordRequest(RecordCreationRequest):
    task_reminders: ReminderRules = Field(
        default=(), alias="taskReminders", strict=False
    )
    crm_object: str | None = Field(default=None, alias="crmObject", min_length=1)


class GeneratedDraftRequest(CommandModel):
    record_id: NewRecordId = Field(alias="recordId")
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")


class PreviewRequest(ValuesRequest):
    record_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="recordId"
    )
    expected_version: int | None = Field(default=None, alias="expectedVersion", gt=0)
    draft_record_id: NewRecordId | None = Field(default=None, alias="draftRecordId")

    parent_draft: RelatedDraftRequest | None = Field(default=None, alias="parentDraft")
    related_drafts: list[RelatedDraftRequest] = Field(
        default_factory=list[RelatedDraftRequest], alias="relatedDrafts", max_length=50
    )

    @model_validator(mode="after")
    def validate_draft_identity(self) -> Self:
        if self.draft_record_id is not None and (
            self.record_id is not None or self.expected_version is not None
        ):
            message = "A draftRecordId requires a create preview"
            raise ValueError(message)
        if (self.parent_draft or self.related_drafts) and self.draft_record_id is None:
            message = "A related preview requires a create draft"
            raise ValueError(message)
        return self


class VersionRequest(CommandModel):
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    expected_version: int = Field(alias="expectedVersion", gt=0)


class PlacementRequest(CommandModel):
    kind: Literal["start", "end", "before", "after"] = "end"
    record_id: str | None = Field(
        default=None,
        alias="recordId",
        pattern=r"^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$",
    )

    def command(self) -> Placement:
        return Placement(self.kind, UUID(self.record_id) if self.record_id else None)


class TaskDistributionRequest(VersionRequest):
    placement: PlacementRequest | None = None
    reservation: ReservationChange | None = None
    release_future_reservations: bool = Field(
        default=False, alias="releaseFutureReservations"
    )
    list_id: UUID = Field(alias="listId", strict=False)
    board_id: Annotated[UUID, Field(strict=False)] | None = Field(alias="boardId")
    stage_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="stageId"
    )
    type_id: str | None = Field(default=None, alias="typeId", max_length=63)
    assignee_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="assigneeId"
    )
    inputs: dict[str, JsonValue] = Field(default_factory=dict, max_length=100)
    time_zone: str = Field(
        default="UTC", alias="timeZone", min_length=1, max_length=100
    )


class TaskListMoveRequest(VersionRequest):
    source_list_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="sourceListId"
    )
    target_list_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="targetListId"
    )
    crm_object: str | None = Field(
        default=None, alias="crmObject", pattern=r"^[A-Z][A-Za-z0-9]{0,62}$"
    )
    crm_record: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="crmRecordId"
    )
    link_only: bool = Field(default=False, alias="linkOnly")
    parent_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="parentId"
    )
    detach_record: bool = Field(default=False, alias="detachRecord")
    confirmed: bool = False
    time_zone: str = Field(
        default="UTC", alias="timeZone", min_length=1, max_length=100
    )


class TaskListReorderRequest(VersionRequest):
    list_id: Annotated[UUID, Field(strict=False)] | None = Field(
        alias="listId", default=None
    )
    anchor: UUID = Field(strict=False)
    placement: Literal["before", "after"]
    as_sibling: bool = Field(default=False, alias="asSibling")


class TaskListLocationsRequest(CommandModel):
    ids: list[Annotated[UUID, Field(strict=False)]] = Field(
        min_length=1, max_length=100
    )


class TaskRepeatRequest(VersionRequest):
    token: str | None = Field(max_length=100)
    rule: TaskRecurrence | None


class TaskRepeatResponse(BaseModel):
    token: str | None
    rule: TaskRecurrence | None
    can_configure: bool = Field(alias="canConfigure")


class UpdateValuesRequest(VersionRequest):
    release_future_reservations: bool = Field(
        default=False, alias="releaseFutureReservations"
    )
    values: dict[str, JsonValue]
    title_locale: str = Field(
        default="en",
        alias="titleLocale",
        pattern=r"^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$",
    )
    time_zone: str = Field(
        default="UTC", alias="timeZone", min_length=1, max_length=100
    )


class CatalogueValuesRequest(CommandModel):
    values: dict[str, JsonValue]
    record_id: NewRecordId | None = Field(default=None, alias="recordId")


class CatalogueUpdateValuesRequest(CommandModel):
    expected_version: int = Field(alias="expectedVersion", gt=0)
    values: dict[str, JsonValue]
    title_locale: str = Field(
        default="en",
        alias="titleLocale",
        pattern=r"^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$",
    )


class DisabledRequest(CommandModel):
    expected_version: int = Field(alias="expectedVersion", gt=0)
    disabled: bool


class BindingRequest(CommandModel):
    expected_policy_revision: int = Field(alias="expectedPolicyRevision", gt=0)
    enabled: bool


class PermissionModel(CommandModel):
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    action: Literal[
        "read",
        "create",
        "update",
        "archive",
        "restore",
        "delete",
        "write",
        "relate",
        "assign",
        "read_feed",
        "comment",
        "attach",
        "*",
    ]
    scope: Literal["all", "denied", "own", "group"]
    field_key: str | None = Field(
        default=None, alias="fieldKey", min_length=1, max_length=63
    )

    def to_rule(self) -> Permission:
        return Permission(self.object_key, self.action, self.scope, self.field_key)

    @classmethod
    def from_rule(cls, rule: Permission) -> PermissionModel:
        return cls.model_validate(
            {
                "objectKey": rule.object_key,
                "fieldKey": rule.field_key,
                "action": rule.action,
                "scope": rule.scope,
            }
        )


class PermissionsRequest(CommandModel):
    expected_policy_revision: int = Field(alias="expectedPolicyRevision", gt=0)
    permissions: list[PermissionModel] = Field(max_length=16384)


class PolicyResponse(BaseModel):
    policy_revision: int = Field(alias="policyRevision")
    permissions: list[PermissionModel]

    @classmethod
    def from_state(cls, state: PolicyState) -> PolicyResponse:
        return cls.model_validate(
            {
                "policyRevision": state.revision,
                "permissions": [
                    PermissionModel.from_rule(rule) for rule in state.permissions
                ],
            }
        )


class ChangeResponse(BaseModel):
    policy_revision: int = Field(alias="policyRevision")
    changed: bool

    @classmethod
    def from_change(cls, result: PolicyChange) -> ChangeResponse:
        return cls.model_validate(
            {"policyRevision": result.revision, "changed": result.changed}
        )


class BindingResponse(BaseModel):
    kind: str
    source_id: str = Field(alias="sourceId")
    target_ids: list[str] = Field(alias="targetIds")
    policy_revision: int = Field(alias="policyRevision")

    @classmethod
    def from_state(cls, state: BindingState) -> BindingResponse:
        return cls.model_validate(
            {
                "kind": state.kind,
                "sourceId": str(state.source_id),
                "targetIds": [str(value) for value in state.target_ids],
                "policyRevision": state.revision,
            }
        )


class FilterRequest(CommandModel):
    filters: list[dict[str, JsonValue]] | None = Field(default=None, max_length=20)


class SearchRequest(FilterRequest):
    search: str | None = Field(default=None, max_length=200)


class TaskWorkspaceRequest(CommandModel):
    kind: Literal["inbox", "crm", "list"]
    object_key: str | None = Field(
        default=None, alias="objectKey", pattern=r"^[A-Z][A-Za-z0-9]{0,62}$"
    )
    list_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="listId"
    )

    board_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="boardId"
    )
    backlog: bool = False

    @model_validator(mode="after")
    def require_context(self) -> TaskWorkspaceRequest:
        if (self.kind == "crm") != (self.object_key is not None) or (
            self.kind == "list"
        ) != (self.list_id is not None):
            message = "Task workspace selection must match its list or CRM context"
            raise ValueError(message)
        if (self.board_id is not None or self.backlog) and self.kind == "inbox":
            message = "Board and backlog require a list"
            raise ValueError(message)
        if self.board_id is not None and self.backlog:
            message = "Select either a board or the list backlog"
            raise ValueError(message)
        return self

    def command(self) -> TaskWorkspaceQuery:
        return TaskWorkspaceQuery(
            self.object_key, self.list_id, self.board_id, self.backlog
        )


class QueryRequest(SearchRequest):
    limit: int = Field(default=50, ge=1, le=100)
    offset: int = Field(default=0, ge=0)
    sort_field: str | None = Field(
        default=None, alias="sortField", min_length=1, max_length=63
    )
    sort_direction: Literal["asc", "desc"] = Field(default="asc", alias="sortDirection")
    task_workspace: TaskWorkspaceRequest | None = Field(
        default=None, alias="taskWorkspace"
    )

    @model_validator(mode="after")
    def explicit_sort(self) -> QueryRequest:
        if self.sort_field is None and self.sort_direction != "asc":
            message = "sortDirection must be 'asc' when sortField is omitted"
            raise ValueError(message)
        return self

    def to_query(self) -> RecordQuery:
        return RecordQuery(
            self.limit,
            self.offset,
            self.filters,
            self.sort_field,
            self.sort_direction,
            self.search,
            self.task_workspace.command() if self.task_workspace else None,
        )


class RelationHydrationRequest(CommandModel):
    fields: list[Annotated[str, Field(pattern=r"^[a-z][A-Za-z0-9]{0,62}$")]] | None = (
        Field(default=None, max_length=50)
    )
    limit: int = Field(default=50, ge=1, le=50)

    @model_validator(mode="after")
    def distinct_fields(self) -> RelationHydrationRequest:
        if self.fields is None and "fields" in self.model_fields_set:
            message = "Relation hydration fields must be an explicit array"
            raise ValueError(message)
        if self.fields is not None and len(set(self.fields)) != len(self.fields):
            message = "Relation hydration fields must be distinct"
            raise ValueError(message)
        return self

    def options(self) -> RelationHydration:
        return RelationHydration(
            None if self.fields is None else tuple(self.fields), self.limit
        )


class ExplicitRelationHydrationRequest(RelationHydrationRequest):
    fields: list[Annotated[str, Field(pattern=r"^[a-z][A-Za-z0-9]{0,62}$")]] | None = (
        Field(max_length=50)
    )

    @model_validator(mode="after")
    def explicit_fields(self) -> ExplicitRelationHydrationRequest:
        if self.fields is None:
            message = "Record hydration requires explicit fields"
            raise ValueError(message)
        return self


class TableQueryRequest(QueryRequest):
    task_tree_roots: bool = Field(default=False, alias="taskTreeRoots")
    known_records: KnownRecordsRequest | None = Field(
        default=None, alias="knownRecords"
    )
    hydrate_relations: RelationHydrationRequest | None = Field(
        default=None, alias="hydrateRelations"
    )

    def to_query(self) -> RecordQuery:
        return replace(super().to_query(), task_tree_roots=self.task_tree_roots)


class PageResponse(BaseModel):
    items: list[HydratedRecordResponse]
    total: int
    policy_revision: int = Field(alias="policyRevision")

    @classmethod
    def from_page(cls, page: RecordPage) -> PageResponse:
        return cls.model_validate(
            {
                "items": [
                    HydratedRecordResponse.from_record(item) for item in page.items
                ],
                "total": page.total,
                "policyRevision": page.policy_revision,
            }
        )


class CountResponse(BaseModel):
    count: int


class LabelsRequest(CommandModel):
    ids: list[Annotated[UUID, Field(strict=False)]] | None = Field(
        default=None, max_length=100
    )
    search: str | None = Field(default=None, max_length=200)
    limit: int = Field(default=50, ge=1, le=100)
    offset: int = Field(default=0, ge=0)


class CustomOptionRequest(CommandModel):
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    label: str = Field(min_length=1, max_length=120)


class VersionedRecordItem(CommandModel):
    id: UUID = Field(strict=False)
    expected_version: int = Field(alias="expectedVersion", gt=0)


class DeleteRecordsRequest(CommandModel):
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    records: list[VersionedRecordItem] = Field(min_length=1)


class UpdateRecordsRequest(ValuesRequest):
    records: list[VersionedRecordItem] = Field(min_length=1)
