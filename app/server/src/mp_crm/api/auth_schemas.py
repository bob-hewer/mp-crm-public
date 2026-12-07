"""HTTP command DTOs and generic record envelopes; NOT a duplicate User entity."""

from typing import Annotated, Literal, Self, cast

from pydantic import (
    UUID4,
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    SecretStr,
    SerializerFunctionWrapHandler,
    model_serializer,
)

from mp_crm.records.models import RecordResult
from mp_crm.records.serialization import record_payload

NewRecordId = Annotated[UUID4, Field(strict=False)]


class CommandModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class LoginRequest(CommandModel):
    email: str = Field(min_length=1, max_length=254)
    password: SecretStr = Field(min_length=1, max_length=1024)
    remember_me: bool = Field(default=False, alias="rememberMe")


class CreateUserRequest(CommandModel):
    email: str = Field(min_length=1, max_length=254)
    display_name: str = Field(alias="displayName", min_length=1, max_length=200)
    password: SecretStr = Field(min_length=14, max_length=1024)


class BlockUserRequest(CommandModel):
    expected_version: int = Field(alias="expectedVersion", gt=0)
    blocked: bool


class ResetPasswordRequest(CommandModel):
    expected_version: int = Field(alias="expectedVersion", gt=0)
    password: SecretStr = Field(min_length=14, max_length=1024)


class UpdateUserRequest(CommandModel):
    expected_version: int = Field(alias="expectedVersion", gt=0)
    values: dict[str, JsonValue]
    title_locale: str = Field(
        default="en",
        alias="titleLocale",
        pattern=r"^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$",
    )
    pending_calculations: list[str] = Field(
        default_factory=list, alias="pendingCalculations"
    )


class ReferencePresentationResponse(BaseModel):
    open: Literal["record", "user"] | None
    has_image: bool = Field(alias="hasImage")
    color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")

    @model_serializer(mode="wrap")
    def serialize(self, handler: SerializerFunctionWrapHandler) -> dict[str, object]:
        result = cast("dict[str, object]", handler(self))
        if self.color is None:
            result.pop("color", None)
        return result


class SubtaskCountsResponse(BaseModel):
    total: int = Field(ge=0)
    completed: int = Field(ge=0)


class RecordResponse(BaseModel):
    """One envelope for any entity; values are never enumerated as User columns."""

    object_key: str = Field(alias="objectKey")
    id: str
    record_id: str | None = Field(default=None, alias="recordId")
    version: int
    model_revision: str = Field(alias="modelRevision")
    created_at: str | None = Field(default=None, alias="createdAt")
    updated_at: str | None = Field(default=None, alias="updatedAt")
    deleted_at: str | None = Field(alias="deletedAt")
    created_by: str | None = Field(default=None, alias="createdBy")
    updated_by: str | None = Field(default=None, alias="updatedBy")
    values: dict[str, JsonValue]
    expression_numbers: dict[str, str | None] | None = Field(
        default=None, alias="expressionNumbers"
    )
    expression_copies: dict[str, dict[str, str]] | None = Field(
        default=None, alias="expressionCopies"
    )
    subtask_counts: SubtaskCountsResponse | None = Field(
        default=None, alias="subtaskCounts"
    )
    reference_label: str | None = Field(default=None, alias="referenceLabel")
    reference_readable: bool = Field(default=True, alias="referenceReadable")
    administrative_permissions: list[str] = Field(
        default_factory=list, alias="administrativePermissions"
    )
    reference_presentation: ReferencePresentationResponse | None = Field(
        default=None, alias="referencePresentation"
    )

    @model_serializer(mode="wrap")
    def serialize(self, handler: SerializerFunctionWrapHandler) -> dict[str, object]:
        result = cast("dict[str, object]", handler(self))
        for name, alias in (
            ("record_id", "recordId"),
            ("created_at", "createdAt"),
            ("updated_at", "updatedAt"),
            ("created_by", "createdBy"),
            ("updated_by", "updatedBy"),
        ):
            if name not in self.model_fields_set:
                result.pop(name, None)
                result.pop(alias, None)
        for key in (
            "expressionNumbers",
            "expression_numbers",
            "expressionCopies",
            "expression_copies",
            "referencePresentation",
            "reference_presentation",
            "subtaskCounts",
            "subtask_counts",
            "relationPreviews",
            "relation_previews",
        ):
            if result.get(key) is None:
                result.pop(key, None)
        return result

    @classmethod
    def from_record(cls, record: RecordResult) -> Self:
        return cls.model_validate(record_payload(record))


class RelationPreviewResponse(BaseModel):
    # The embedded envelope has no relationPreviews, so hydration is one level.
    items: list[RecordResponse] = Field(max_length=50)
    total: int = Field(ge=0)
    complete: bool
    at_version: int = Field(alias="atVersion", gt=0)
    policy_revision: int = Field(alias="policyRevision", ge=0)
    model_revision: str = Field(alias="modelRevision")
    dependencies: list[str]


class HydratedRecordResponse(RecordResponse):
    relation_previews: dict[str, RelationPreviewResponse | None] | None = Field(
        default=None, alias="relationPreviews", max_length=50
    )


class AnonymousSessionResponse(BaseModel):
    authenticated: Literal[False] = False


class SessionResponse(BaseModel):
    authenticated: Literal[True] = True
    csrf_token: str = Field(alias="csrfToken")
    expires_at: str = Field(alias="expiresAt")
    user: RecordResponse
