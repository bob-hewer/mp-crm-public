"""Protected HTTP adapters for system User commands and generic User fields."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request

from mp_crm.api.auth_policy import AuthHttpPolicy
from mp_crm.api.auth_schemas import (
    BlockUserRequest,
    CreateUserRequest,
    RecordResponse,
    UpdateUserRequest,
)
from mp_crm.core.auth.authenticated_users import AuthenticatedUsers

router = APIRouter(
    prefix="/api/iam/users", tags=["System users"], route_class=DishkaRoute
)


@router.get("")
async def list_users(  # noqa: PLR0913 - public query parameters and injected services
    request: Request,
    service: FromDishka[AuthenticatedUsers],
    policy: FromDishka[AuthHttpPolicy],
    limit: int = 50,
    offset: int = 0,
    search: str | None = None,
) -> list[RecordResponse]:
    policy.require_origin(request, mutation=False)
    records = await service.list_users(
        policy.token(request), limit=limit, offset=offset, search=search
    )
    return [RecordResponse.from_record(record) for record in records]


@router.get("/{user_id}")
async def get_user(
    user_id: UUID,
    request: Request,
    service: FromDishka[AuthenticatedUsers],
    policy: FromDishka[AuthHttpPolicy],
) -> RecordResponse:
    policy.require_origin(request, mutation=False)
    return RecordResponse.from_record(await service.get(policy.token(request), user_id))


@router.post("", status_code=201)
async def create_user(
    payload: CreateUserRequest,
    request: Request,
    service: FromDishka[AuthenticatedUsers],
    policy: FromDishka[AuthHttpPolicy],
) -> RecordResponse:
    policy.require_origin(request)
    user = await service.create(
        policy.token(request),
        policy.csrf(request),
        email=payload.email,
        display_name=payload.display_name,
        password=payload.password.get_secret_value(),
    )
    return RecordResponse.from_record(user)


@router.patch("/{user_id}")
async def update_user(
    user_id: UUID,
    payload: UpdateUserRequest,
    request: Request,
    service: FromDishka[AuthenticatedUsers],
    policy: FromDishka[AuthHttpPolicy],
) -> RecordResponse:
    policy.require_origin(request)
    user = await service.update_profile(
        policy.token(request),
        policy.csrf(request),
        user_id,
        payload.expected_version,
        values=dict(payload.values),
        title_locale=payload.title_locale,
    )
    return RecordResponse.from_record(user)


@router.put("/{user_id}/blocked")
async def block_user(
    user_id: UUID,
    payload: BlockUserRequest,
    request: Request,
    service: FromDishka[AuthenticatedUsers],
    policy: FromDishka[AuthHttpPolicy],
) -> RecordResponse:
    policy.require_origin(request)
    return RecordResponse.from_record(
        await service.set_blocked(
            policy.token(request),
            policy.csrf(request),
            user_id,
            payload.expected_version,
            blocked=payload.blocked,
        )
    )
