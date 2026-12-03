"""The option endpoint is a read-only, authenticated draft query."""

from typing import Annotated, Literal, cast
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import Field, JsonValue

from mp_crm.api.auth_schemas import CommandModel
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
    expected_version: int | None = Field(default=None, alias="expectedVersion", gt=0)
    values: dict[str, JsonValue] = Field(default_factory=dict)
    purpose: Literal["select", "suggest", "filter"] = "select"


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
        ),
        mutation=True,
        read=True,
        record_objects=frozenset({object_key}),
    )
