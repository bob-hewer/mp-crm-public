"Kanban routes perform transport validation and use authorized application commands."

from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Header, Request

from mp_crm.api.access_schemas import SearchRequest
from mp_crm.api.auth_schemas import RecordResponse
from mp_crm.api.integrity_errors import record_write_diagnostics
from mp_crm.api.presentation_schemas import (
    KanbanBoardRequest,
    KanbanCardsRequest,
    KanbanCreateRequest,
    KanbanMoveRequest,
)
from mp_crm.api.presentation_services import KanbanHttpServices
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.presentation.requests import KanbanBoardQuery, KanbanMove, KanbanPageQuery

router = APIRouter(
    prefix="/api/views/{object_key}/kanban", tags=["Kanban"], route_class=DishkaRoute
)


@router.post("/columns")
async def columns(
    object_key: str,
    payload: SearchRequest,
    request: Request,
    services: FromDishka[KanbanHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.queries.columns(
            actor, object_key, payload.filters, payload.search
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )


@router.post("/board")
async def board(
    object_key: str,
    payload: KanbanBoardRequest,
    request: Request,
    services: FromDishka[KanbanHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.queries.board(
            actor,
            object_key,
            KanbanBoardQuery(
                filters=payload.filters,
                search=payload.search,
                known_records=payload.known_records.command()
                if payload.known_records
                else None,
                sort_field=payload.sort_field,
                sort_direction=payload.sort_direction,
                task_workspace=payload.task_workspace.command()
                if payload.task_workspace
                else None,
            ),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )


@router.post("/cards")
async def cards(
    object_key: str,
    payload: KanbanCardsRequest,
    request: Request,
    services: FromDishka[KanbanHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.queries.cards(
            actor,
            object_key,
            KanbanPageQuery(
                payload.option,
                sort_field=payload.sort_field,
                sort_direction=payload.sort_direction,
                task_workspace=payload.task_workspace.command()
                if payload.task_workspace
                else None,
                limit=payload.limit,
                offset=payload.offset,
                filters=payload.filters,
                search=payload.search,
                known_records=payload.known_records.command()
                if payload.known_records
                else None,
            ),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )


@router.post("/create", status_code=201)
async def create(
    object_key: str,
    payload: KanbanCreateRequest,
    request: Request,
    services: FromDishka[KanbanHttpServices],
    idempotency_key: Annotated[
        str | None, Header(alias="Idempotency-Key", max_length=128)
    ] = None,
) -> RecordResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.commands.create(
            actor,
            object_key,
            payload.option,
            RecordCreate(
                payload.model_revision,
                dict(payload.values),
                idempotency_key,
                payload.time_zone,
                payload.title_locale,
                on_authorized=record_write_diagnostics(
                    request,
                    {
                        *payload.values,
                        *(draft.field_key for draft in payload.related_drafts),
                    },
                ),
                record_id=payload.record_id,
                related_drafts=tuple(
                    draft.command() for draft in payload.related_drafts
                ),
            ),
        ),
        record_objects=frozenset(
            {object_key, *(draft.object_key for draft in payload.related_drafts)}
        ),
        mutation=True,
    )
    return RecordResponse.from_record(result)


@router.post("/move")
async def move(
    object_key: str,
    payload: KanbanMoveRequest,
    request: Request,
    services: FromDishka[KanbanHttpServices],
    idempotency_key: Annotated[
        str, Header(alias="Idempotency-Key", min_length=1, max_length=128)
    ],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: services.commands.move(
            actor,
            object_key,
            KanbanMove(
                UUID(payload.record_id),
                payload.expected_version,
                payload.model_revision,
                payload.expected_board_revision,
                payload.option,
                payload.placement.command(),
                idempotency_key,
                dict(payload.transition_inputs),
            ),
        ),
        record_objects=frozenset({object_key}),
        mutation=True,
    )
