"""Liveness HTTP endpoint."""

from typing import TypedDict

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Response, status

from mp_crm.core.config import Settings
from mp_crm.core.contracts import IDatabaseProbe


class HealthResponse(TypedDict):
    """Liveness response contract."""

    status: str
    service: str


class ReadinessChecks(TypedDict):
    """Readiness dependency results."""

    database: str


class ReadinessResponse(TypedDict):
    """Database readiness response contract."""

    status: str
    checks: ReadinessChecks


router = APIRouter(route_class=DishkaRoute)


@router.get("/api/health/live")
async def live(settings: FromDishka[Settings]) -> HealthResponse:
    """Report that the HTTP process and its application DI scope are alive."""
    _ = settings
    return {"status": "ok", "service": "mp-crm-python"}


@router.get("/api/health/ready")
async def ready(
    probe: FromDishka[IDatabaseProbe],
    response: Response,
) -> ReadinessResponse:
    """Report whether a bounded minimal database query succeeds."""
    if await probe.is_available():
        return {"status": "ok", "checks": {"database": "ok"}}
    response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
    return {"status": "unavailable", "checks": {"database": "unavailable"}}
