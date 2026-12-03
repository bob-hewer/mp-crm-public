from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.workflows.action_invocations import ActionRequest, WorkflowActions
from mp_crm.core.workflows.human import WorkflowHumanTasks

router = APIRouter(
    prefix="/api/workflow-actions", tags=["Workflow actions"], route_class=DishkaRoute
)


class InvokeAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    object_key: str = Field(alias="objectKey", max_length=63)
    record_ids: tuple[UUID, ...] = Field(alias="recordIds", default=(), max_length=500)
    idempotency_key: str = Field(alias="idempotencyKey", min_length=1, max_length=128)
    surface: str | None = Field(default=None, max_length=64)


@router.get("")
async def list_actions(
    request: Request,
    object_key: str,
    surface: str,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowActions],
) -> dict[str, object]:
    return {
        "items": await boundary.execute(
            request,
            lambda actor: service.list(actor, object_key, surface),
            record_objects=frozenset(),
        )
    }


@router.post("/{workflow_id}/invoke")
async def invoke_action(  # noqa: PLR0913 - HTTP request and injected action, session and form owners
    workflow_id: UUID,
    payload: InvokeAction,
    human: FromDishka[WorkflowHumanTasks],
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowActions],
) -> dict[str, object]:
    async def invoke(actor: UUID) -> dict[str, object]:
        run = await service.invoke(
            actor,
            workflow_id,
            ActionRequest(
                payload.object_key,
                payload.record_ids,
                payload.idempotency_key,
                payload.surface,
            ),
        )
        result: dict[str, object] = {
            "runId": str(run.id),
            "status": run.status,
            "versionId": str(run.version_id),
        }
        if run.status == "waiting" and (
            forms := await human.inline_pending(actor, run.id)
        ):
            result["inlineForm"] = forms[0].public()
        return result

    return await boundary.execute(request, invoke, mutation=True)
