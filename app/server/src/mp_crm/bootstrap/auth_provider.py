"""Authentication composition uses the ONE existing UnitOfWork and User record API."""

from datetime import timedelta

from dishka import Provider, Scope

from mp_crm.api.auth_policy import AuthHttpPolicy
from mp_crm.api.login_services import LoginHttpServices
from mp_crm.core.auth.api_access import ApiAccess
from mp_crm.core.auth.authenticated_users import AuthenticatedUsers
from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.auth.i_login_throttle import ILoginThrottle
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.login_ports import LoginPorts
from mp_crm.core.auth.login_service import LoginService
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.auth.session_lifecycle import SessionLifecycle
from mp_crm.core.config import Environment, Settings
from mp_crm.core.identity.user_profile_editor import UserProfileEditor
from mp_crm.orm.auth.login_throttle import LoginThrottle
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.security.utc_clock import UtcClock


def _policy(settings: Settings) -> AuthenticationPolicy:
    return AuthenticationPolicy(
        idle_timeout=timedelta(minutes=settings.session_idle_minutes),
        absolute_timeout=timedelta(hours=settings.session_absolute_hours),
    )


def _http_policy(settings: Settings) -> AuthHttpPolicy:
    return AuthHttpPolicy(
        origin=settings.auth_web_origin,
        cookie_name=settings.auth_cookie_name,
        origin_aliases=settings.auth_web_origins[1:],
        secure_cookie=settings.env is Environment.PRODUCTION
        or settings.auth_web_origin.startswith("https://"),
    )


def create_auth_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(_policy, provides=AuthenticationPolicy)
    provider.provide(_http_policy, provides=AuthHttpPolicy)
    provider.provide(UtcClock, provides=IClock)
    provider.provide(SessionRepository, provides=ISessionRepository)
    provider.provide(LoginThrottle, provides=ILoginThrottle)
    provider.provide(LoginPorts)
    provider.provide(LoginService)
    provider.provide(LoginHttpServices)
    provider.provide(SessionAccess)
    provider.provide(SessionLifecycle)
    provider.provide(UserProfileEditor)
    provider.provide(AuthenticatedUsers)
    provider.provide(ApiAccess)
    return provider
