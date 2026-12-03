from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, JsonValue

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.api.workflow_execution_routes import HistoryQuery
from mp_crm.core.workflows.human import WorkflowHumanTasks

router = APIRouter(
    prefix="/api/workflow-tasks", tags=["Workflow tasks"], route_class=DishkaRoute
)


class HumanReply(BaseModel):
    model_config = ConfigDict(extra="forbid")
    response: dict[str, JsonValue]
    revision: int | None = Field(default=None, alias="runRevision", ge=1)


@router.get("")
async def pending(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowHumanTasks],
    query: Annotated[HistoryQuery, Depends()],
) -> dict[str, object]:
    items = await boundary.execute(
        request, lambda actor: service.pending(actor, query.limit, query.offset)
    )
    return {"items": [task.public() for task in items]}


@router.get("/inline")
async def inline_pending(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowHumanTasks],
) -> dict[str, object]:
    items = await boundary.execute(request, service.inline_pending)
    return {"items": [task.public() for task in items]}


@router.get("/{task_id}")
async def details(
    task_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowHumanTasks],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.details(actor, task_id)
    )


@router.post("/{task_id}/resolve")
async def resolve(
    task_id: UUID,
    payload: HumanReply,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowHumanTasks],
) -> dict[str, object]:
    task = await boundary.execute(
        request,
        lambda actor: service.resolve(
            actor, task_id, payload.response, revision=payload.revision
        ),
        mutation=True,
    )
    return task.public()
