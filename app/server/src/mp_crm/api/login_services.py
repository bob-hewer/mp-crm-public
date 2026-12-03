"""Transport collaborators for password login and safe profile projection."""

from dataclasses import dataclass

from mp_crm.api.auth_policy import AuthHttpPolicy
from mp_crm.core.access.self_profile import SelfProfile
from mp_crm.core.auth.login_service import LoginService


@dataclass(frozen=True, slots=True)
class LoginHttpServices:
    service: LoginService
    policy: AuthHttpPolicy
    profiles: SelfProfile
