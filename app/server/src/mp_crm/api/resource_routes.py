"""Authorized resource catalogue and projected localization dictionaries."""

from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Query, Request

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.configuration.public_resources import PublicResources
from mp_crm.core.metadata.effective_catalogue import EffectiveCatalogue
from mp_crm.orm.presentation.filter_presets import (
    PresetChange,
    PresetCopy,
    PresetFavorite,
)
from mp_crm.presentation.filter_presets import FilterPresets

router = APIRouter(prefix="/api", tags=["Runtime resources"], route_class=DishkaRoute)


@router.get("/metadata/objects")
async def objects(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    catalogue: FromDishka[EffectiveCatalogue],
) -> dict[str, object]:
    return await boundary.execute(request, catalogue.get, record_objects=frozenset())


@router.get("/ui/translations/{locale}")
async def translations(
    locale: str,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    resources: FromDishka[PublicResources],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: resources.translations(actor, locale),
        record_objects=frozenset(),
    )


@router.get("/filters/{key}/presets")
async def filter_presets(
    key: str,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[FilterPresets],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.catalog(actor, key),
        record_objects=frozenset({key}),
    )


@router.put("/filters/{key}/presets/{preset_id}")
async def save_filter_preset(  # noqa: PLR0913 - HTTP address, request body and session services
    key: str,
    preset_id: UUID,
    body: PresetChange,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[FilterPresets],
) -> None:
    await boundary.execute(
        request,
        lambda actor: service.save(actor, key, preset_id, body),
        mutation=True,
        record_objects=frozenset({key}),
    )


@router.delete("/filters/{key}/presets/{preset_id}")
async def remove_filter_preset(  # noqa: PLR0913 - HTTP address, request body and session services
    key: str,
    preset_id: UUID,
    expected_version: Annotated[int, Query(alias="expectedVersion", ge=1)],
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[FilterPresets],
) -> None:
    await boundary.execute(
        request,
        lambda actor: service.remove(actor, key, preset_id, expected_version),
        mutation=True,
        record_objects=frozenset({key}),
    )


@router.put("/filters/{key}/presets/{preset_id}/favorite")
async def favorite_filter_preset(  # noqa: PLR0913 - HTTP address, request body and session services
    key: str,
    preset_id: UUID,
    body: PresetFavorite,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[FilterPresets],
) -> None:
    await boundary.execute(
        request,
        lambda actor: service.favorite(actor, key, preset_id, enabled=body.favorite),
        mutation=True,
        record_objects=frozenset({key}),
    )


@router.post("/filters/{key}/presets/{preset_id}/copy")
async def copy_filter_preset(  # noqa: PLR0913 - HTTP address, request body and session services
    key: str,
    preset_id: UUID,
    body: PresetCopy,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[FilterPresets],
) -> None:
    await boundary.execute(
        request,
        lambda actor: service.copy(actor, key, preset_id, body),
        mutation=True,
        record_objects=frozenset({key, "User"}),
    )
