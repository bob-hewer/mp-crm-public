"""Authenticated live OpenAPI and Swagger UI; no shared user-schema cache."""

from typing import cast
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, FastAPI, Request
from fastapi.openapi.docs import get_swagger_ui_html
from fastapi.responses import HTMLResponse, JSONResponse

from mp_crm.api.openapi_projection import build_openapi
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.metadata.effective_catalogue import EffectiveCatalogue
from mp_crm.core.workflows.api_catalogue import WorkflowApiCatalogue

router = APIRouter(prefix="/api", route_class=DishkaRoute)


@router.get("/openapi.json", include_in_schema=False)
async def openapi(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    catalogue: FromDishka[EffectiveCatalogue],
    actions: FromDishka[WorkflowApiCatalogue],
) -> JSONResponse:
    async def project(
        actor: UUID,
    ) -> tuple[dict[str, object], tuple[dict[str, object], ...]]:
        projection = await catalogue.get(actor)
        objects = cast("list[dict[str, object]]", projection["objects"])
        api_actions = await actions.get(
            actor,
            tuple(
                str(item["key"])
                for item in objects
                if item["persistence"] == "physical"
            ),
        )
        return projection, api_actions

    projection, api_actions = await boundary.execute(request, project)
    app = cast("FastAPI", request.app)
    document = build_openapi(
        cast("dict[str, object]", app.openapi()),
        projection,
        boundary.policy.cookie_name,
        actions=api_actions,
    )
    return JSONResponse(
        document,
        headers={"Cache-Control": "private, no-store", "Vary": "Cookie, Authorization"},
    )


@router.get("/docs", include_in_schema=False)
async def docs(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    catalogue: FromDishka[EffectiveCatalogue],
) -> HTMLResponse:
    await boundary.execute(request, catalogue.get)
    # Assets use FastAPI's documented Swagger UI CDN; no entity data is embedded.
    # Session cookie is already HttpOnly; authorize X-CSRF-Token from /api/auth/session
    # for Try-it-out writes. Origin checks remain unchanged.
    response = get_swagger_ui_html(
        openapi_url="/api/openapi.json",
        title="MP CRM API",
        swagger_ui_parameters={"persistAuthorization": False, "withCredentials": True},
    )
    response.headers["Cache-Control"] = "private, no-store"
    response.headers["Vary"] = "Cookie"
    return response
