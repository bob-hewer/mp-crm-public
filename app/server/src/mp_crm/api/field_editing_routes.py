"""Explicit field-value reads use the existing authorized FieldEditing owner."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import BaseModel, Field, JsonValue

from mp_crm.api.auth_schemas import CommandModel
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.records.field_editing import FieldAddress

router = APIRouter(tags=["Field editing"], route_class=DishkaRoute)


class FieldValueRequest(CommandModel):
    object_key: str = Field(alias="objectKey", pattern=r"^[A-Za-z][A-Za-z0-9_]{0,62}$")
    record_id: UUID = Field(alias="recordId", strict=False)
    field_key: str = Field(alias="fieldKey", pattern=r"^[A-Za-z][A-Za-z0-9_]{0,62}$")
    expected_version: int = Field(alias="expectedVersion", gt=0)
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    policy_revision: int = Field(alias="policyRevision", ge=0)


class FieldValueResponse(BaseModel):
    object_key: str = Field(alias="objectKey")
    record_id: UUID = Field(alias="recordId")
    field_key: str = Field(alias="fieldKey")
    value: JsonValue
    at_version: int = Field(alias="atVersion")
    model_revision: str = Field(alias="modelRevision")
    policy_revision: int = Field(alias="policyRevision")


@router.post("/api/field-values/snapshot")
async def field_value_snapshot(
    payload: FieldValueRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    editing: FromDishka[FieldEditing],
) -> FieldValueResponse:
    result = await boundary.execute(
        request,
        lambda actor: editing.value_snapshot(
            actor,
            FieldAddress(payload.object_key, payload.record_id, payload.field_key),
            payload.expected_version,
            model_revision=payload.model_revision,
            policy_revision=payload.policy_revision,
        ),
        mutation=True,
        read=True,
        record_objects=frozenset({payload.object_key}),
    )
    return FieldValueResponse.model_validate(result)
