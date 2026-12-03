"""Calendar routes never update dates directly in SQL."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.auth_schemas import RecordResponse
from mp_crm.api.presentation_schemas import CalendarRequest, RescheduleRequest
from mp_crm.api.presentation_services import CalendarHttpServices
from mp_crm.presentation.requests import CalendarChange, CalendarQuery

router = APIRouter(
    prefix="/api/views/{object_key}/calendar",
    tags=["Calendar"],
    route_class=DishkaRoute,
)


@router.post("/query")
async def events(
    object_key: str,
    payload: CalendarRequest,
    request: Request,
    services: FromDishka[CalendarHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.queries.events(
            actor,
            object_key,
            CalendarQuery(
                payload.start,
                payload.end_exclusive,
                payload.timezone,
                payload.filters,
                payload.search,
                payload.known_records.command() if payload.known_records else None,
                payload.mapping.command() if payload.mapping else None,
                tuple(payload.fields),
            ),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )


@router.post("/{record_id}/reschedule")
async def reschedule(
    object_key: str,
    record_id: UUID,
    payload: RescheduleRequest,
    request: Request,
    services: FromDishka[CalendarHttpServices],
) -> RecordResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.commands.reschedule(
            actor,
            object_key,
            CalendarChange(
                record_id,
                payload.expected_version,
                payload.model_revision,
                payload.start,
                payload.end_exclusive,
                payload.all_day,
                payload.time_zone,
                payload.mapping.command() if payload.mapping else None,
            ),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
    )
    return RecordResponse.from_record(result)
