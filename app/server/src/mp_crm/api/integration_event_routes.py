from datetime import datetime
from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Header, Request
from pydantic import BaseModel, ConfigDict, Field

from mp_crm.api.integration_event_services import IntegrationEventHttpServices
from mp_crm.core.integrations.models import EventSubscription, SubscriptionCreate

router = APIRouter(
    prefix="/api/integrations/event-subscriptions",
    tags=["Integration events"],
    route_class=DishkaRoute,
)


class SubscriptionResponse(BaseModel):
    model_config = ConfigDict(populate_by_name=True)
    id: UUID
    object_key: str = Field(alias="objectKey")
    event_types: list[str] = Field(alias="eventTypes")
    webhook_url: str = Field(alias="webhookUrl")
    created_at: datetime = Field(alias="createdAt")

    @classmethod
    def from_subscription(cls, value: EventSubscription) -> "SubscriptionResponse":
        return cls(
            id=value.id,
            objectKey=value.object_key,
            eventTypes=list(value.event_types),
            webhookUrl=value.webhook_url,
            createdAt=value.created_at,
        )


@router.post("", status_code=201)
async def create_subscription(
    payload: SubscriptionCreate,
    request: Request,
    services: FromDishka[IntegrationEventHttpServices],
    idempotency_key: Annotated[
        str | None, Header(alias="Idempotency-Key", max_length=128)
    ] = None,
) -> SubscriptionResponse:
    item = await services.boundary.execute(
        request,
        lambda actor: services.subscriptions.create(actor, payload, idempotency_key),
        mutation=True,
        record_objects=frozenset({payload.object_key}),
    )
    return SubscriptionResponse.from_subscription(item)


@router.get("")
async def list_subscriptions(
    request: Request, services: FromDishka[IntegrationEventHttpServices]
) -> list[SubscriptionResponse]:
    items = await services.boundary.execute(request, services.subscriptions.list)
    return [SubscriptionResponse.from_subscription(item) for item in items]


@router.get("/{subscription_id}")
async def get_subscription(
    subscription_id: UUID,
    request: Request,
    services: FromDishka[IntegrationEventHttpServices],
) -> SubscriptionResponse:
    item = await services.boundary.execute(
        request, lambda actor: services.subscriptions.get(actor, subscription_id)
    )
    return SubscriptionResponse.from_subscription(item)


@router.delete("/{subscription_id}")
async def delete_subscription(
    subscription_id: UUID,
    request: Request,
    services: FromDishka[IntegrationEventHttpServices],
) -> dict[str, bool]:
    await services.boundary.execute(
        request,
        lambda actor: services.subscriptions.delete(actor, subscription_id),
        mutation=True,
    )
    return {"deleted": True}
