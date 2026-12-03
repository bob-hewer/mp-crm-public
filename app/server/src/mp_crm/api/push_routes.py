"""Session-owned browser subscription endpoints."""

from typing import Annotated

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import AfterValidator, Field

from mp_crm.api.auth_schemas import CommandModel
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.integrations.web_push import push_origin
from mp_crm.orm.push_delivery import PushSubscriptions

router = APIRouter(
    prefix="/api/notifications/push", tags=["Notifications"], route_class=DishkaRoute
)


def _endpoint(value: str) -> str:
    push_origin(value)
    return value


class Endpoint(CommandModel):
    endpoint: Annotated[str, Field(max_length=2048), AfterValidator(_endpoint)]


class BrowserKeys(CommandModel):
    p256dh: str = Field(pattern=r"^[A-Za-z0-9_-]{87}=?$")
    auth: str = Field(pattern=r"^[A-Za-z0-9_-]{22}(?:==)?$")


class Subscription(Endpoint):
    keys: BrowserKeys


@router.get("/config")
async def config(
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    subscriptions: FromDishka[PushSubscriptions],
) -> dict[str, str]:
    return {
        "publicKey": await boundary.execute(
            request, subscriptions.public_key, read=True
        )
    }


@router.put("/subscription", status_code=204)
async def subscribe(
    payload: Subscription,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    subscriptions: FromDishka[PushSubscriptions],
) -> None:
    await boundary.execute(
        request,
        lambda actor: subscriptions.subscribe(actor, payload.endpoint),
        mutation=True,
    )


@router.delete("/subscription", status_code=204)
async def unsubscribe(
    payload: Endpoint,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    subscriptions: FromDishka[PushSubscriptions],
) -> None:
    await boundary.execute(
        request,
        lambda actor: subscriptions.unsubscribe(actor, payload.endpoint),
        mutation=True,
    )


@router.post("/subscription/status")
async def subscription_status(
    payload: Endpoint,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    subscriptions: FromDishka[PushSubscriptions],
) -> dict[str, bool]:
    enabled = await boundary.execute(
        request, lambda actor: subscriptions.enabled(actor, payload.endpoint), read=True
    )
    return {"enabled": enabled}
