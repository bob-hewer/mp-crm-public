"""Role grants are changed only by explicit versioned administrative commands."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.access_schemas import ChangeResponse, PermissionsRequest, PolicyResponse
from mp_crm.api.access_services import AccessHttpServices

router = APIRouter(
    prefix="/api/iam/roles", tags=["Role policy"], route_class=DishkaRoute
)


@router.get("/{role_id}/permissions")
async def get_permissions(
    role_id: UUID,
    request: Request,
    services: FromDishka[AccessHttpServices],
) -> PolicyResponse:
    state = await services.boundary.execute(
        request, lambda actor: services.policies.get(actor, role_id)
    )
    return PolicyResponse.from_state(state)


@router.put("/{role_id}/permissions")
async def replace_permissions(
    role_id: UUID,
    payload: PermissionsRequest,
    request: Request,
    services: FromDishka[AccessHttpServices],
) -> ChangeResponse:
    result = await services.boundary.execute(
        request,
        lambda actor: services.policies.replace(
            actor,
            role_id,
            payload.expected_policy_revision,
            tuple(item.to_rule() for item in payload.permissions),
        ),
        mutation=True,
    )
    return ChangeResponse.from_change(result)


@router.get("/catalogue")
async def role_catalogue(
    request: Request,
    services: FromDishka[AccessHttpServices],
) -> dict[str, object]:
    return await services.boundary.execute(request, services.policies.catalogue)
