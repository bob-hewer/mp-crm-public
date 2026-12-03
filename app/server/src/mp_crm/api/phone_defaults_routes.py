"""Shared phone defaults transport; no arbitrary settings dictionary."""

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.configuration.phone_defaults import PhoneDefaults

router = APIRouter(
    prefix="/api/configuration/phone-defaults",
    tags=["Configuration"],
    route_class=DishkaRoute,
)


class PhoneDefaultsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True, strict=True)
    expected_revision: int = Field(alias="expectedRevision", ge=1)
    default_country: str | None = Field(alias="defaultCountry", max_length=2)
    display_format: str = Field(alias="displayFormat", max_length=20)


@router.get("")
async def get_defaults(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[PhoneDefaults],
) -> dict[str, object]:
    return (
        await boundary.execute(request, service.get, record_objects=frozenset())
    ).payload()


@router.put("")
async def save_defaults(
    payload: PhoneDefaultsRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[PhoneDefaults],
) -> dict[str, object]:
    return (
        await boundary.execute(
            request,
            lambda actor: service.replace(
                actor,
                payload.expected_revision,
                payload.default_country,
                payload.display_format,
            ),
            mutation=True,
        )
    ).payload()
