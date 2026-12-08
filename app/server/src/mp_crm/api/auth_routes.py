"""Session HTTP transport: cookies/JSON only; business operations are injected."""

from contextlib import suppress

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request, Response

from mp_crm.api.auth_policy import AuthHttpPolicy
from mp_crm.api.auth_schemas import (
    AnonymousSessionResponse,
    InitialSetupRequest,
    InitialSetupStatus,
    LoginRequest,
    RecordResponse,
    SessionResponse,
)
from mp_crm.api.login_services import LoginHttpServices
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.self_profile import SelfProfile
from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.auth.models import AuthenticatedSession
from mp_crm.core.auth.session_lifecycle import SessionLifecycle
from mp_crm.core.identity.initial_setup import InitialSetup

router = APIRouter(prefix="/api/auth", tags=["Authentication"], route_class=DishkaRoute)


@router.get("/setup", include_in_schema=False)
async def setup_status(
    request: Request,
    policy: FromDishka[AuthHttpPolicy],
    setup: FromDishka[InitialSetup],
) -> InitialSetupStatus:
    policy.require_origin(request, mutation=False)
    return InitialSetupStatus(pending=await setup.pending())


@router.post("/setup", status_code=204, include_in_schema=False)
async def claim_initial_administrator(
    payload: InitialSetupRequest,
    request: Request,
    policy: FromDishka[AuthHttpPolicy],
    setup: FromDishka[InitialSetup],
) -> Response:
    policy.require_origin(request)
    await setup.claim(
        email=payload.email,
        display_name=payload.display_name,
        password=payload.password.get_secret_value(),
        username=payload.username,
    )
    return Response(status_code=204)


async def _response(
    context: AuthenticatedSession, csrf_token: str, profiles: SelfProfile
) -> SessionResponse:
    return SessionResponse.model_validate(
        {
            "csrfToken": csrf_token,
            "expiresAt": context.session.expires_at.isoformat(),
            "user": RecordResponse.from_record(await profiles.project(context.user.id)),
        }
    )


@router.post("/login")
async def login(
    payload: LoginRequest,
    request: Request,
    response: Response,
    services: FromDishka[LoginHttpServices],
) -> SessionResponse:
    services.policy.require_origin(request)
    address = request.client.host if request.client else "unknown"
    grant = await services.service.login(
        payload.email,
        payload.password.get_secret_value(),
        address,
        previous_token=services.policy.token(request),
        remember_me=payload.remember_me,
    )
    services.policy.set_cookie(response, grant)
    return await _response(grant.context, grant.csrf_token, services.profiles)


@router.get("/session", response_model=SessionResponse | AnonymousSessionResponse)
async def describe(
    request: Request,
    response: Response,
    service: FromDishka[SessionLifecycle],
    policy: FromDishka[AuthHttpPolicy],
    profiles: FromDishka[SelfProfile],
) -> SessionResponse | AnonymousSessionResponse:
    policy.require_origin(request, mutation=False)
    try:
        description = await service.describe(policy.token(request))
    except AuthenticationRequiredError:
        policy.clear_cookie(response)
        return AnonymousSessionResponse()
    return await _response(description.context, description.csrf_token, profiles)


@router.get("/me")
async def me(
    request: Request,
    service: FromDishka[SessionLifecycle],
    policy: FromDishka[AuthHttpPolicy],
    profiles: FromDishka[SelfProfile],
) -> RecordResponse:
    policy.require_origin(request, mutation=False)
    user = await service.me(policy.token(request))
    return RecordResponse.from_record(await profiles.project(user.id))


@router.get("/profile-metadata")
async def profile_metadata(
    request: Request,
    service: FromDishka[SessionLifecycle],
    policy: FromDishka[AuthHttpPolicy],
    metadata: FromDishka[AuthorizedMetadata],
) -> dict[str, object]:
    policy.require_origin(request, mutation=False)
    user = await service.me(policy.token(request))
    return await metadata.self_profile(user.id)


@router.post("/rotate")
async def rotate(
    request: Request,
    response: Response,
    service: FromDishka[SessionLifecycle],
    policy: FromDishka[AuthHttpPolicy],
    profiles: FromDishka[SelfProfile],
) -> SessionResponse:
    policy.require_origin(request)
    grant = await service.rotate(policy.token(request), policy.csrf(request))
    policy.set_cookie(response, grant)
    return await _response(grant.context, grant.csrf_token, profiles)


@router.post("/logout", status_code=204)
async def logout(
    request: Request,
    service: FromDishka[SessionLifecycle],
    policy: FromDishka[AuthHttpPolicy],
) -> Response:
    policy.require_origin(request)
    # Expired/absent sessions are already logged out. Invalid CSRF is NOT suppressed.
    with suppress(AuthenticationRequiredError):
        await service.logout(policy.token(request), policy.csrf(request))
    response = Response(status_code=204)
    policy.clear_cookie(response)
    return response
