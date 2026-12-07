"""Operator invocation/history/recovery, through the current session boundary."""

from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, ConfigDict, Field, JsonValue

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.workflows.executions import WorkflowExecutions

router = APIRouter(prefix="/api", tags=["Workflow executions"], route_class=DishkaRoute)


class InvokeWorkflow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    idempotency_key: str = Field(alias="idempotencyKey", min_length=1, max_length=128)
    inputs: dict[str, JsonValue] = Field(default_factory=dict)
    input_bindings: dict[str, JsonValue] = Field(
        default_factory=dict, alias="inputBindings"
    )


class ControlWorkflow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_revision: int = Field(alias="expectedRevision", ge=1, strict=True)


class HistoryQuery(BaseModel):
    limit: int = Field(default=50, ge=1, le=100)
    offset: int = Field(default=0, ge=0)


@router.post("/workflows/{workflow_id}/invoke")
async def invoke(
    workflow_id: UUID,
    payload: InvokeWorkflow,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowExecutions],
) -> dict[str, object]:
    run = await boundary.execute(
        request,
        lambda actor: service.invoke(
            actor,
            workflow_id,
            payload.idempotency_key,
            payload.inputs,
            input_bindings=payload.input_bindings,
        ),
        mutation=True,
    )
    return run.public()


@router.get("/workflows/{workflow_id}/runs")
async def history(
    workflow_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowExecutions],
    query: Annotated[HistoryQuery, Depends()],
) -> dict[str, object]:
    items = await boundary.execute(
        request,
        lambda actor: service.page(actor, workflow_id, query.limit, query.offset),
    )
    return {"items": list(items)}


@router.get("/workflow-runs/{run_id}")
async def get(
    run_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowExecutions],
    query: Annotated[HistoryQuery, Depends()],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.get(actor, run_id, query.limit, query.offset)
    )


@router.post("/workflow-runs/{run_id}/retry")
async def retry(
    run_id: UUID,
    payload: ControlWorkflow,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowExecutions],
) -> dict[str, object]:
    result = await boundary.execute(
        request,
        lambda actor: service.control(
            actor, run_id, payload.expected_revision, retry=True
        ),
        mutation=True,
    )
    return result.public()


@router.post("/workflow-runs/{run_id}/cancel")
async def cancel(
    run_id: UUID,
    payload: ControlWorkflow,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowExecutions],
) -> dict[str, object]:
    result = await boundary.execute(
        request,
        lambda actor: service.control(
            actor, run_id, payload.expected_revision, retry=False
        ),
        mutation=True,
    )
    return result.public()
