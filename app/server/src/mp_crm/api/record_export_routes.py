from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import Field

from mp_crm.api.access_schemas import TableQueryRequest
from mp_crm.api.auth_schemas import CommandModel
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.record_export import Cell, RecordExport

router = APIRouter(
    prefix="/api/records", tags=["Authorized records"], route_class=DishkaRoute
)


class ExportRequest(CommandModel):
    fields: list[Annotated[str, Field(min_length=1, max_length=127)]] = Field(
        min_length=1
    )
    query: TableQueryRequest = Field(default_factory=TableQueryRequest)
    record_ids: list[Annotated[UUID, Field(strict=False)]] | None = Field(
        default=None, alias="recordIds"
    )


@router.post("/{object_key}/export")
async def export_records(
    object_key: str,
    payload: ExportRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[RecordExport],
) -> dict[str, list[list[Cell]]]:
    rows = await boundary.execute(
        request,
        lambda actor: service.rows(
            actor,
            object_key,
            tuple(payload.fields),
            payload.query.to_query(),
            tuple(payload.record_ids) if payload.record_ids is not None else None,
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )
    return {"rows": rows}
