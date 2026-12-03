"""Authenticated shell, private preferences, table resources and projected layouts."""

from typing import Annotated

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Query, Request

from mp_crm.api.access_schemas import TableQueryRequest
from mp_crm.api.presentation_schemas import PreferencesRequest
from mp_crm.api.presentation_services import UIHttpServices
from mp_crm.core.configuration.public_resources import PublicResources

router = APIRouter(
    prefix="/api", tags=["Presentation resources"], route_class=DishkaRoute
)


@router.get("/ui/bootstrap")
async def bootstrap(
    request: Request, services: FromDishka[UIHttpServices]
) -> dict[str, object]:
    return await services.boundary.execute(
        request, services.shell.get, record_objects=frozenset({"User"})
    )


@router.get("/ui/navigation")
async def navigation(
    request: Request,
    services: FromDishka[UIHttpServices],
    resources: FromDishka[PublicResources],
) -> dict[str, object]:
    return await services.boundary.execute(
        request, resources.navigation, record_objects=frozenset()
    )


@router.get("/ui/preferences")
async def preferences(
    request: Request, services: FromDishka[UIHttpServices]
) -> dict[str, object]:
    result = await services.boundary.execute(
        request, services.preferences.get, record_objects=frozenset()
    )
    return {
        "version": result.version,
        "values": result.values,
        "recovered": result.recovered,
    }


@router.put("/ui/preferences")
async def save_preferences(
    payload: PreferencesRequest, request: Request, services: FromDishka[UIHttpServices]
) -> dict[str, object]:
    result = await services.boundary.execute(
        request,
        lambda actor: services.preferences.replace(
            actor, payload.expected_version, dict(payload.values)
        ),
        mutation=True,
    )
    return {"version": result.version, "values": result.values}


@router.get("/layouts/{object_key}/{kind}")
async def layout(
    object_key: str,
    kind: str,
    request: Request,
    services: FromDishka[UIHttpServices],
    template: Annotated[str | None, Query(max_length=120)] = None,
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: (
            services.layouts.for_task_creation(actor, kind, template)
            if object_key == "Task" and template is not None
            else services.layouts.get(actor, object_key, kind)
        ),
        record_objects=frozenset(),
    )


@router.post("/views/{object_key}/table/query")
async def table(
    object_key: str,
    payload: TableQueryRequest,
    request: Request,
    services: FromDishka[UIHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.tables.page(
            actor,
            object_key,
            payload.to_query(),
            hydration=payload.hydrate_relations.options()
            if payload.hydrate_relations is not None
            else None,
            known_records=payload.known_records.command()
            if payload.known_records is not None
            else None,
        ),
        mutation=True,
        read=True,
        record_objects=frozenset({object_key}),
    )
