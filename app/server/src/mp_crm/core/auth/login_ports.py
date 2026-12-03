"""Typed collaborators used by the LoginService application service."""

from dataclasses import dataclass

from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.auth.i_login_throttle import ILoginThrottle
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.credential_verifier import CredentialVerifier
from mp_crm.core.identity.i_account_repository import IAccountRepository


@dataclass(frozen=True, slots=True)
class LoginPorts:
    uow: IUnitOfWork
    accounts: IAccountRepository
    verifier: CredentialVerifier
    sessions: ISessionRepository
    throttle: ILoginThrottle
    clock: IClock
    policy: AuthenticationPolicy
