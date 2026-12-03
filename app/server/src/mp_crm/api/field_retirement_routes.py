"""Administrator access to field data retained by a file rebuild."""

from typing import Literal
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import Field

from mp_crm.api.auth_schemas import CommandModel
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.orm.configuration.field_retirements import RetirementDecision
from mp_crm.orm.configuration.retirement_administration import (
    FieldRetirementAdministration,
)

router = APIRouter(
    prefix="/api/admin/configuration/retirements",
    tags=["Configuration publication"],
    route_class=DishkaRoute,
)


class RetirementRequest(CommandModel):
    decision_id: UUID = Field(alias="decisionId", strict=False)
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    field_key: str = Field(alias="fieldKey", min_length=1, max_length=63)
    action: Literal["keep", "transfer", "delete"]
    target_key: str | None = Field(default=None, alias="targetKey", max_length=63)
    confirmation: str = Field(default="", max_length=63)


@router.get("")
async def pending(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[FieldRetirementAdministration],
) -> dict[str, object]:
    return await boundary.execute(request, administration.pending)


@router.post("/resolve")
async def resolve(
    payload: RetirementRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    administration: FromDishka[FieldRetirementAdministration],
) -> dict[str, object]:
    decision = RetirementDecision(
        payload.decision_id,
        payload.object_key,
        payload.field_key,
        payload.action,
        payload.target_key,
        payload.confirmation,
    )
    return await boundary.execute(
        request, lambda actor: administration.resolve(actor, decision), mutation=True
    )
