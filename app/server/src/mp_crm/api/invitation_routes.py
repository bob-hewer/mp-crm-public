"""Manually distributed one-use registration and recovery links."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import Field, JsonValue, SecretStr

from mp_crm.api.auth_policy import AuthHttpPolicy
from mp_crm.api.auth_schemas import CommandModel, NewRecordId, RecordResponse
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.core.identity.invitations import Invitations
from mp_crm.core.identity.password_reset import PasswordReset

router = APIRouter(tags=["Invitations"], route_class=DishkaRoute)


class CreateInvitationRequest(CommandModel):
    record_id: NewRecordId | None = Field(default=None, alias="recordId")
    email: str = Field(min_length=1, max_length=254)
    values: dict[str, JsonValue] = Field(default_factory=dict[str, JsonValue])
    title_locale: str = Field(
        default="en",
        alias="titleLocale",
        pattern=r"^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$",
    )


class InvitationTokenRequest(CommandModel):
    token: SecretStr = Field(min_length=1, max_length=128)


class AcceptInvitationRequest(InvitationTokenRequest):
    expected_version: int = Field(alias="expectedVersion", gt=0)
    values: dict[str, JsonValue]
    password: SecretStr = Field(min_length=14, max_length=1024)
    password_confirmation: SecretStr = Field(
        alias="passwordConfirmation", min_length=1, max_length=1024
    )


class CreatePasswordResetRequest(CommandModel):
    expected_version: int = Field(alias="expectedVersion", gt=0)


class AcceptPasswordResetRequest(InvitationTokenRequest):
    username: str = Field(min_length=8, max_length=254)
    password: SecretStr = Field(min_length=14, max_length=1024)
    password_confirmation: SecretStr = Field(
        alias="passwordConfirmation", min_length=1, max_length=1024
    )


@router.post("/api/iam/invitations", status_code=201)
async def create_invitation(
    payload: CreateInvitationRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[Invitations],
    policy: FromDishka[AuthHttpPolicy],
) -> dict[str, object]:
    grant = await boundary.execute(
        request,
        lambda actor: service.create(
            actor,
            payload.email,
            dict(payload.values),
            title_locale=payload.title_locale,
            record_id=payload.record_id,
        ),
        mutation=True,
    )
    return {
        "user": RecordResponse.from_record(grant.user),
        "url": f"{policy.origin}/invite#token={grant.token}",
        "expiresAt": grant.expires_at.isoformat(),
    }


@router.post("/api/auth/invitations/preview")
async def preview_invitation(
    payload: InvitationTokenRequest,
    request: Request,
    service: FromDishka[Invitations],
    policy: FromDishka[AuthHttpPolicy],
) -> dict[str, object]:
    policy.require_origin(request)
    return await service.preview(payload.token.get_secret_value())


@router.post("/api/auth/invitations/accept", status_code=204)
async def accept_invitation(
    payload: AcceptInvitationRequest,
    request: Request,
    service: FromDishka[Invitations],
    policy: FromDishka[AuthHttpPolicy],
) -> None:
    policy.require_origin(request)
    await service.accept(
        payload.token.get_secret_value(),
        payload.expected_version,
        dict(payload.values),
        payload.password.get_secret_value(),
        payload.password_confirmation.get_secret_value(),
    )


@router.post("/api/iam/users/{user_id}/password-reset", status_code=201)
async def create_password_reset(  # noqa: PLR0913 - Path, command, request and injected HTTP collaborators.
    user_id: UUID,
    payload: CreatePasswordResetRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[PasswordReset],
    policy: FromDishka[AuthHttpPolicy],
) -> dict[str, object]:
    grant = await boundary.execute(
        request,
        lambda actor: service.create(actor, user_id, payload.expected_version),
        mutation=True,
    )
    return {
        "user": RecordResponse.from_record(grant.user),
        "url": f"{policy.origin}/reset-password#token={grant.token}",
        "expiresAt": grant.expires_at.isoformat(),
    }


@router.get("/api/iam/users/{user_id}/invitation")
async def invitation_info(
    user_id: UUID,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[Invitations],
    policy: FromDishka[AuthHttpPolicy],
) -> dict[str, object]:
    result = await boundary.execute(
        request, lambda actor: service.info(actor, user_id), mutation=False
    )
    token = result.pop("token", None)
    if isinstance(token, str):
        result["url"] = f"{policy.origin}/invite#token={token}"
    return result


@router.post("/api/iam/users/{user_id}/invitation", status_code=201)
async def renew_invitation(  # noqa: PLR0913 - Path, command, request and injected HTTP collaborators.
    user_id: UUID,
    payload: CreatePasswordResetRequest,
    request: Request,
    boundary: FromDishka[SessionHttpBoundary],
    service: FromDishka[Invitations],
    policy: FromDishka[AuthHttpPolicy],
) -> dict[str, object]:
    grant = await boundary.execute(
        request,
        lambda actor: service.renew(actor, user_id, payload.expected_version),
        mutation=True,
    )
    return {
        "user": RecordResponse.from_record(grant.user),
        "url": f"{policy.origin}/invite#token={grant.token}",
        "expiresAt": grant.expires_at.isoformat(),
    }


@router.post("/api/auth/password-resets/preview")
async def preview_password_reset(
    payload: InvitationTokenRequest,
    request: Request,
    service: FromDishka[PasswordReset],
    policy: FromDishka[AuthHttpPolicy],
) -> dict[str, object]:
    policy.require_origin(request)
    return await service.preview(payload.token.get_secret_value())


@router.post("/api/auth/password-resets/accept", status_code=204)
async def accept_password_reset(
    payload: AcceptPasswordResetRequest,
    request: Request,
    service: FromDishka[PasswordReset],
    policy: FromDishka[AuthHttpPolicy],
) -> None:
    policy.require_origin(request)
    await service.accept(
        payload.token.get_secret_value(),
        payload.password.get_secret_value(),
        payload.password_confirmation.get_secret_value(),
        payload.username,
    )
