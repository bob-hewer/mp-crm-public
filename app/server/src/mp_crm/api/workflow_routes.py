"""Session/CSRF-protected workflow authoring endpoints."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.service_fields import (
    ServiceFieldCreation,
    publish_service_field,
)

router = APIRouter(prefix="/api/workflows", tags=["Workflows"], route_class=DishkaRoute)


class SaveWorkflow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_revision: int = Field(ge=0, strict=True)
    name: str = Field(min_length=1, max_length=120)
    draft: dict[str, object]


class PublishWorkflow(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_revision: int = Field(ge=1, strict=True)


class ActivateWorkflow(PublishWorkflow):
    active: StrictBool


@router.post("/service-fields", status_code=201)
async def create_service_field(
    payload: ServiceFieldCreation,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[ConfigurationAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: publish_service_field(service, actor, payload),
        mutation=True,
    )


@router.get("")
async def list_workflows(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowAdministration],
) -> dict[str, object]:
    return {"items": list(await boundary.execute(request, service.list))}


class SaveAction(BaseModel):
    model_config = ConfigDict(extra="forbid")
    expected_revision: int = Field(ge=0, strict=True)
    definition: Action


@router.get("/actions/catalogue")
async def list_actions(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowAdministration],
) -> dict[str, object]:
    return {"items": list(await boundary.execute(request, service.list_actions))}


@router.post("/actions/{action_id}")
async def save_action(
    action_id: UUID,
    payload: SaveAction,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.save_action(
            actor, action_id, payload.expected_revision, payload.definition
        ),
        mutation=True,
    )


@router.get("/{workflow_id}")
async def get_workflow(
    workflow_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request, lambda actor: service.get(actor, workflow_id)
    )


@router.post("/{workflow_id}")
async def save_workflow(
    workflow_id: UUID,
    payload: SaveWorkflow,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.save(
            actor, workflow_id, payload.expected_revision, payload.name, payload.draft
        ),
        mutation=True,
    )


@router.post("/{workflow_id}/publish")
async def publish_workflow(
    workflow_id: UUID,
    payload: PublishWorkflow,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.publish(actor, workflow_id, payload.expected_revision),
        mutation=True,
    )


@router.post("/{workflow_id}/activation")
async def activate_workflow(
    workflow_id: UUID,
    payload: ActivateWorkflow,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[WorkflowAdministration],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: service.set_active(
            actor, workflow_id, payload.expected_revision, active=payload.active
        ),
        mutation=True,
    )
