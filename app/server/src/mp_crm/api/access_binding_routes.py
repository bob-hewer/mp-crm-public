"""Typed security links with current-session authorization and CSRF checks."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.access_schemas import BindingRequest, BindingResponse, ChangeResponse
from mp_crm.api.access_services import AccessHttpServices
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.models import BindingKind


def binding_router(prefix: str, segment: str, kind: BindingKind) -> APIRouter:
    router = APIRouter(
        prefix=prefix, tags=["Access assignments"], route_class=DishkaRoute
    )

    @router.get(
        "/{source_id}/" + segment,
        operation_id=f"read_{kind}",
    )
    async def get_bindings(
        source_id: UUID,
        request: Request,
        services: FromDishka[AccessHttpServices],
    ) -> BindingResponse:
        state = await services.boundary.execute(
            request, lambda actor: services.bindings.get(actor, kind, source_id)
        )
        return BindingResponse.from_state(state)

    @router.put(
        "/{source_id}/" + segment + "/{target_id}",
        operation_id=f"set_{kind}",
    )
    async def set_binding(
        source_id: UUID,
        target_id: UUID,
        payload: BindingRequest,
        request: Request,
        services: FromDishka[AccessHttpServices],
    ) -> ChangeResponse:
        result = await services.boundary.execute(
            request,
            lambda actor: services.bindings.set(
                actor,
                BindingChange(
                    kind,
                    source_id,
                    target_id,
                    payload.expected_policy_revision,
                    enabled=payload.enabled,
                ),
            ),
            mutation=True,
        )
        return ChangeResponse.from_change(result)

    return router


members_router = binding_router("/api/iam/groups", "members", "group_member")
user_roles_router = binding_router("/api/iam/users", "roles", "user_role")
group_roles_router = binding_router("/api/iam/groups", "roles", "group_role")


@user_roles_router.get("/{user_id}/groups")
async def user_groups(
    user_id: UUID, request: Request, services: FromDishka[AccessHttpServices]
) -> BindingResponse:
    state = await services.boundary.execute(
        request, lambda actor: services.bindings.user_groups(actor, user_id)
    )
    return BindingResponse.from_state(state)
