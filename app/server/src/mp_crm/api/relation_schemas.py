"""Relation commands are typed requests; entity fields still come from metadata."""

from typing import Annotated, Literal, Self
from uuid import UUID

from pydantic import BaseModel, Field, model_validator

from mp_crm.api.access_schemas import QueryRequest
from mp_crm.api.auth_schemas import CommandModel
from mp_crm.core.access.relation_request import RelationReadSelection
from mp_crm.relations.models import RecordReference, RelationChange


class ReferenceRequest(CommandModel):
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    record_id: UUID = Field(alias="recordId", strict=False)

    def reference(self) -> RecordReference:
        return RecordReference(self.object_key, self.record_id)


class RelationReadRequest(CommandModel):
    anchor: ReferenceRequest
    direction: Literal["forward", "reverse"] = "forward"
    related_object: str | None = Field(
        default=None, alias="relatedObject", min_length=1, max_length=63
    )
    query: QueryRequest = Field(default_factory=QueryRequest)


class RelationCandidateSelection(CommandModel):
    selected: list[ReferenceRequest] = Field(default_factory=list[ReferenceRequest])
    selected_ids: list[Annotated[UUID, Field(strict=False)]] = Field(
        default_factory=list[UUID], alias="selectedIds"
    )

    @model_validator(mode="after")
    def one_selection_transport(self) -> Self:
        if {"selected", "selected_ids"} <= self.model_fields_set:
            message = "Use selected references or compact selectedIds, not both"
            raise ValueError(message)
        return self

    def compact_selection(self) -> tuple[UUID, ...] | None:
        if "selected_ids" not in self.model_fields_set:
            return None
        return tuple(dict.fromkeys(self.selected_ids))


class RelationQueryRequest(RelationReadRequest, RelationCandidateSelection):
    pass


class RelationReadProofRequest(CommandModel):
    expected_version: int = Field(alias="expectedVersion", gt=0)
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    policy_revision: int = Field(alias="policyRevision", ge=0)


class RelationPageRequest(RelationReadRequest):
    record_ids: list[Annotated[UUID, Field(strict=False)]] | None = Field(
        default=None, alias="recordIds", max_length=100
    )
    selected_ids: list[Annotated[UUID, Field(strict=False)]] | None = Field(
        default=None, alias="selectedIds"
    )
    proof: RelationReadProofRequest | None = None

    @model_validator(mode="after")
    def selected_proof(self) -> Self:
        if (self.selected_ids is None) != (self.proof is None):
            message = "Selected relation reads require their current field proof"
            raise ValueError(message)
        if self.selected_ids is not None and self.record_ids is not None:
            message = "Use selected membership or bounded recordIds, not both"
            raise ValueError(message)
        return self

    def selection(self) -> RelationReadSelection | None:
        if self.selected_ids is None or self.proof is None:
            return None
        return RelationReadSelection(
            tuple(dict.fromkeys(self.selected_ids)),
            self.proof.expected_version,
            self.proof.model_revision,
            self.proof.policy_revision,
        )


class RelationPreviewsRequest(CommandModel):
    anchors: list[ReferenceRequest] = Field(min_length=1, max_length=50)
    direction: Literal["forward", "reverse"] = "forward"
    related_object: str = Field(alias="relatedObject", min_length=1, max_length=63)


class RelationMutationRequest(CommandModel):
    anchor: ReferenceRequest
    direction: Literal["forward", "reverse"] = "forward"
    expected_version: int = Field(alias="expectedVersion", gt=0)
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    target: ReferenceRequest | None = None


class RelationChangeResponse(BaseModel):
    object_key: str = Field(alias="objectKey")
    record_id: UUID = Field(alias="recordId")
    version: int
    model_revision: str = Field(alias="modelRevision")
    changed: bool

    @classmethod
    def from_change(cls, change: RelationChange) -> RelationChangeResponse:
        # Assignment may remove row access. Never serialize record values in this
        # response.
        return cls.model_validate(
            {
                "objectKey": change.anchor.object_key,
                "recordId": change.anchor.id,
                "version": change.anchor.version,
                "modelRevision": change.anchor.model_revision,
                "changed": change.changed,
            }
        )


class DraftRelationQueryRequest(RelationCandidateSelection):
    allowed_ids: list[Annotated[UUID, Field(strict=False)]] | None = Field(
        default=None, alias="allowedIds", max_length=100
    )
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    field_key: str = Field(alias="fieldKey", min_length=1, max_length=63)
    related_object: str = Field(alias="relatedObject", min_length=1, max_length=63)
    query: QueryRequest = Field(default_factory=QueryRequest)


class DraftRelationCandidateRequest(DraftRelationQueryRequest):
    unique_context: dict[str, object] = Field(
        default_factory=dict[str, object], alias="uniqueContext"
    )


class DraftRelationPageRequest(CommandModel):
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    field_key: str = Field(alias="fieldKey", min_length=1, max_length=63)
    related_object: str = Field(alias="relatedObject", min_length=1, max_length=63)
    query: QueryRequest = Field(default_factory=QueryRequest)
    selected_ids: list[Annotated[UUID, Field(strict=False)]] = Field(
        alias="selectedIds"
    )
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    policy_revision: int = Field(alias="policyRevision", ge=0)
