"""Task relation rules guarded by the same record boundary as normal mutations."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.access.task_dependency_settings import (
    DependencyEndpoints,
    DependencyRuleChange,
    TaskDependencySettings,
)

router = APIRouter(
    prefix="/api/records/Task", tags=["Task planning"], route_class=DishkaRoute
)
_RULES = "/{successor}/predecessors/{predecessor}/rules"


@router.get(_RULES)
async def dependency_rules(
    successor: UUID,
    predecessor: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    settings: FromDishka[TaskDependencySettings],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: settings.rules(
            actor, DependencyEndpoints(successor, predecessor)
        ),
        read=True,
        record_objects=frozenset({"Task", "TaskList"}),
    )


@router.put(_RULES)
async def configure_dependency_rules(  # noqa: PLR0913 - two endpoint IDs and authenticated command inputs
    successor: UUID,
    predecessor: UUID,
    payload: DependencyRuleChange,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    settings: FromDishka[TaskDependencySettings],
) -> dict[str, object]:
    return await boundary.execute(
        request,
        lambda actor: settings.rules(
            actor, DependencyEndpoints(successor, predecessor), payload
        ),
        mutation=True,
        record_objects=frozenset({"Task", "TaskList"}),
    )
