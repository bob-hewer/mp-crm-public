"""Protected API identities and independent issue, rotate and revoke commands."""

import hashlib
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request, Response

from mp_crm.api.auth_schemas import BlockUserRequest
from mp_crm.api.integration_schemas import (
    CreateIntegrationRequest,
    IntegrationGrantResponse,
    IntegrationResponse,
    UpdateIntegrationRequest,
)
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.identity.virtual_identities import VirtualIdentities

router = APIRouter(
    prefix="/api/iam/integrations", tags=["API integrations"], route_class=DishkaRoute
)


@router.get("")
async def list_integrations(  # noqa: PLR0913 - public pagination/search and injected services
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[VirtualIdentities],
    limit: int = 50,
    offset: int = 0,
    search: str | None = None,
) -> list[IntegrationResponse]:
    identities = await boundary.execute(
        request,
        lambda actor: service.list(actor, limit=limit, offset=offset, search=search),
    )
    return [IntegrationResponse.from_identity(identity) for identity in identities]


@router.post("", status_code=201)
async def create_integration(
    payload: CreateIntegrationRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[VirtualIdentities],
) -> IntegrationGrantResponse:
    grant = await boundary.execute(
        request,
        lambda actor: service.create(
            actor,
            display_name=payload.display_name,
            role_ids=tuple(payload.role_ids),
            group_ids=tuple(payload.group_ids),
        ),
        mutation=True,
    )
    return IntegrationGrantResponse.from_grant(grant)


@router.get("/{user_id}")
async def get_integration(
    user_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[VirtualIdentities],
) -> IntegrationResponse:
    identity = await boundary.execute(
        request, lambda actor: service.get(actor, user_id)
    )
    return IntegrationResponse.from_identity(identity)


@router.patch("/{user_id}")
async def update_integration(
    user_id: UUID,
    payload: UpdateIntegrationRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[VirtualIdentities],
) -> IntegrationResponse:
    identity = await boundary.execute(
        request,
        lambda actor: service.update(
            actor,
            user_id,
            payload.expected_version,
            display_name=payload.display_name,
            role_ids=tuple(payload.role_ids),
            group_ids=tuple(payload.group_ids),
        ),
        mutation=True,
    )
    return IntegrationResponse.from_identity(identity)


@router.put("/{user_id}/blocked")
async def block_integration(
    user_id: UUID,
    payload: BlockUserRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[VirtualIdentities],
) -> IntegrationResponse:
    identity = await boundary.execute(
        request,
        lambda actor: service.set_blocked(
            actor, user_id, payload.expected_version, blocked=payload.blocked
        ),
        mutation=True,
    )
    return IntegrationResponse.from_identity(identity)


@router.post("/{user_id}/key")
async def rotate_integration_key(
    user_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[VirtualIdentities],
) -> IntegrationGrantResponse:
    grant = await boundary.execute(
        request, lambda actor: service.rotate_key(actor, user_id), mutation=True
    )
    return IntegrationGrantResponse.from_grant(grant)


@router.delete("/{user_id}/key")
async def revoke_integration_key(
    user_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[VirtualIdentities],
) -> IntegrationResponse:
    identity = await boundary.execute(
        request, lambda actor: service.revoke_key(actor, user_id), mutation=True
    )
    return IntegrationResponse.from_identity(identity)


@router.get("/{user_id}/avatar.svg", include_in_schema=False)
async def generated_avatar(user_id: UUID) -> Response:
    # Stateless identicon contains no profile data and requires no third-party URL.
    digest = hashlib.sha256(user_id.bytes).digest()
    color = "#" + digest[:3].hex()
    blocks: list[str] = []
    for row in range(5):
        for column in range(3):
            if digest[row * 3 + column] & 1:
                blocks.extend(
                    f'<rect x="{mirrored * 10 + 5}" y="{row * 10 + 5}" '
                    'width="10" height="10"/>'
                    for mirrored in sorted({column, 4 - column})
                )
    svg = (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 60">'
        '<rect width="60" height="60" rx="12" fill="#e2e8f0"/><g fill="'
        + color
        + '">'
        + "".join(blocks)
        + "</g></svg>"
    )
    return Response(
        svg,
        media_type="image/svg+xml",
        headers={
            "Content-Security-Policy": "default-src 'none'; style-src 'none'; sandbox"
        },
    )
