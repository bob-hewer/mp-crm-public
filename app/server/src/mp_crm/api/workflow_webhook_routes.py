from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, HTTPException, Request
from pydantic import JsonValue, TypeAdapter, ValidationError

from mp_crm.core.workflows.webhooks import WebhookRequest, WorkflowWebhooks

router = APIRouter(
    prefix="/api/workflow-webhooks", tags=["Workflow webhooks"], route_class=DishkaRoute
)
MAX_BODY = 100_000
BODY: TypeAdapter[dict[str, JsonValue]] = TypeAdapter(dict[str, JsonValue])


@router.post("/{workflow_id}", status_code=202)
async def receive(
    workflow_id: UUID, request: Request, service: FromDishka[WorkflowWebhooks]
) -> dict[str, object]:
    authorization = request.headers.get("authorization", "")
    if not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="Webhook authentication required")
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > MAX_BODY:
            raise HTTPException(status_code=413, detail="Webhook payload too large")
    try:
        decoded = BODY.validate_json(bytes(body))
    except ValidationError:
        raise HTTPException(
            status_code=422, detail="Webhook body must be a JSON object"
        ) from None
    run = await service.invoke(
        workflow_id,
        WebhookRequest(
            authorization[7:], request.headers.get("idempotency-key", ""), decoded
        ),
    )
    return {"runId": str(run.id), "status": run.status}
