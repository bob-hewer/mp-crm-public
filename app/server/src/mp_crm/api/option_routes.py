"""The option endpoint is a read-only, authenticated draft query."""

from typing import Annotated, Literal, Self, cast
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import Field, JsonValue, model_validator

from mp_crm.api.auth_schemas import CommandModel, NewRecordId
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.options.queries import OptionQueries

router = APIRouter(
    prefix="/api/options", tags=["Field options"], route_class=DishkaRoute
)


class ResolveOptionsRequest(CommandModel):
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    record_id: Annotated[UUID, Field(strict=False)] | None = Field(
        default=None, alias="recordId"
    )
    draft_record_id: NewRecordId | None = Field(default=None, alias="draftRecordId")
    expected_version: int | None = Field(default=None, alias="expectedVersion", gt=0)
    values: dict[str, JsonValue] = Field(default_factory=dict)
    purpose: Literal["select", "suggest", "filter"] = "select"

    @model_validator(mode="after")
    def validate_draft_identity(self) -> Self:
        if self.draft_record_id is not None and (
            self.purpose == "filter"
            or self.record_id is not None
            or self.expected_version is not None
        ):
            message = "A draftRecordId requires a create draft"
            raise ValueError(message)
        return self


@router.post("/{object_key}/{field_key}/resolve")
async def resolve_options(  # noqa: PLR0913 - typed route and application dependencies
    object_key: str,
    field_key: str,
    payload: ResolveOptionsRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    options: FromDishka[OptionQueries],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: options.resolve(
            actor,
            object_key,
            field_key,
            payload.model_revision,
            cast("dict[str, object]", payload.values),
            payload.record_id,
            payload.expected_version,
            payload.purpose,
            draft_record_id=payload.draft_record_id,
        ),
        mutation=True,
        read=True,
        record_objects=frozenset({object_key}),
    )
