"""Administrative reads/preview only: no arbitrary filesystem path or HTTP DDL."""

from typing import cast

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, JsonValue

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.metadata.schema_administration import SchemaAdministration

router = APIRouter(
    prefix="/api/admin/schema", tags=["Schema planning"], route_class=DishkaRoute
)


class SchemaPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    definitions: list[dict[str, JsonValue]] = Field(min_length=1, max_length=100)


@router.get("/objects")
async def catalogue(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    schema: FromDishka[SchemaAdministration],
) -> dict[str, object]:
    return await boundary.execute(request, schema.catalogue)


@router.get("/objects/{object_key}")
async def source(
    object_key: str,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    schema: FromDishka[SchemaAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: schema.source(actor, object_key)
    )


@router.post("/plan")
async def preview(
    payload: SchemaPreviewRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    schema: FromDishka[SchemaAdministration],
) -> dict[str, object]:
    documents = cast("list[dict[str, object]]", payload.definitions)
    # POST requires Origin + CSRF even though preview never publishes the model.
    return await boundary.execute(
        request, lambda actor: schema.preview(actor, documents), mutation=True
    )
