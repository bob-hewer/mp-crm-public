"""List-scoped task boards and administrative resource policies."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.crm_task_root_commands import (
    CrmTaskRootCommands,
    RootOutcomePatch,
    RootState,
)
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.records.task_boards import (
    BoardCatalog,
    BoardChange,
    TaskTypeChange,
    TypeCatalog,
    TypeKey,
)
from mp_crm.relations.models import RecordReference

router = APIRouter(
    prefix="/api/task-planning", tags=["Task planning"], route_class=DishkaRoute
)


@router.get("/lists/{list_id}/boards")
async def boards(
    list_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    settings: FromDishka[TaskBoardSettings],
) -> BoardCatalog:
    return await boundary.execute(request, lambda actor: settings.get(actor, list_id))


@router.put("/lists/{list_id}/boards")
async def configure_boards(
    list_id: UUID,
    payload: BoardChange,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    settings: FromDishka[TaskBoardSettings],
) -> BoardCatalog:
    return await boundary.execute(
        request, lambda actor: settings.save(actor, list_id, payload), mutation=True
    )


@router.put("/types/{key}")
async def configure_type(
    key: TypeKey,
    payload: TaskTypeChange,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    settings: FromDishka[TaskBoardSettings],
) -> TypeCatalog:
    return await boundary.execute(
        request, lambda actor: settings.save_type(actor, key, payload), mutation=True
    )


@router.get("/contexts/{object_key}/impact")
async def root_impact(
    object_key: str,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[CrmTaskRootCommands],
) -> dict[str, int]:
    return await boundary.execute(
        request, lambda actor: service.impact(actor, object_key)
    )


@router.get("/contexts/{object_key}/{record_id}/root")
async def root_state(
    object_key: str,
    record_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[CrmTaskRootCommands],
) -> RootState:
    return await boundary.execute(
        request,
        lambda actor: service.get(actor, RecordReference(object_key, record_id)),
    )


@router.post("/contexts/{object_key}/{record_id}/outcome")
async def root_outcome(  # noqa: PLR0913 - path, authenticated context and request body
    object_key: str,
    record_id: UUID,
    payload: RootOutcomePatch,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[CrmTaskRootCommands],
) -> RootState:
    return await boundary.execute(
        request,
        lambda actor: service.outcome(
            actor, RecordReference(object_key, record_id), payload
        ),
        mutation=True,
    )


@router.post("/tasks/{task_id}/outcome")
async def task_root_outcome(
    task_id: UUID,
    payload: RootOutcomePatch,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[CrmTaskRootCommands],
) -> RootState:
    return await boundary.execute(
        request,
        lambda actor: service.outcome(actor, RecordReference("Task", task_id), payload),
        mutation=True,
    )
