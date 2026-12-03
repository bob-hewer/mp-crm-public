"""Pipeline transport delegates authorization, publication and transitions."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import Field

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.models import ColumnPosition, PipelineConfiguration, PipelineModel

router = APIRouter(prefix="/api/pipelines", tags=["Pipelines"], route_class=DishkaRoute)


class ActivateRequest(PipelineModel):
    status_field: str | None = Field(default=None, alias="statusField")


class SaveRequest(PipelineConfiguration):
    show_column: str | None = Field(default=None, alias="showColumn", max_length=63)
    column_position: ColumnPosition | None = Field(default=None, alias="columnPosition")
    expected_revision: int = Field(alias="expectedRevision", ge=0)


@router.get("/{object_key}")
async def configurations(
    object_key: str,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[PipelineAdministration],
) -> dict[str, object]:
    return await boundary.execute(request, lambda actor: service.get(actor, object_key))


@router.get("/{object_key}/settings")
async def settings(
    object_key: str,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[PipelineAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.settings(actor, object_key)
    )


@router.post("/{object_key}/activate")
async def activate(
    object_key: str,
    payload: ActivateRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[PipelineAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.activate(actor, object_key, payload.status_field),
        mutation=True,
    )


@router.put("/{object_key}")
async def save(
    object_key: str,
    payload: SaveRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[PipelineAdministration],
) -> dict[str, object]:
    config = PipelineConfiguration.model_validate(
        payload.model_dump(
            by_alias=True,
            exclude={
                "expected_revision",
                "show_column",
                "column_position",
                "pipelines",
            },
        )
        | {"pipelines": payload.pipelines}
    )
    return await boundary.execute(
        request,
        lambda actor: service.put(
            actor,
            object_key,
            config,
            payload.expected_revision,
            show_column=payload.show_column,
            column_position=payload.column_position,
        ),
        mutation=True,
    )


@router.get("/{object_key}/records/{record_id}")
async def stage_state(
    object_key: str,
    record_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[PipelineAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.record(actor, object_key, record_id)
    )
