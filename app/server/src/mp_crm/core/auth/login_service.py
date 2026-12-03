"""Login admission, password verification and atomic session issuance."""

from uuid import uuid4

from mp_crm.core.auth.errors import AuthenticationFailedError, LoginRateLimitedError
from mp_crm.core.auth.login_ports import LoginPorts
from mp_crm.core.auth.models import AuthenticatedSession, SessionGrant, StoredSession
from mp_crm.core.execution.context import actor_context
from mp_crm.core.identity.errors import IdentityValidationError
from mp_crm.core.identity.user_state import blocked_at, credential_version
from mp_crm.core.identity.validation import normalize_identifier, validate_password
from mp_crm.security.auth_tokens import (
    create_token,
    throttle_digest,
    token_digest,
    valid_token,
)


class LoginService:
    def __init__(self, ports: LoginPorts) -> None:
        self._uow = ports.uow
        self._accounts = ports.accounts
        self._verifier = ports.verifier
        self._sessions = ports.sessions
        self._throttle = ports.throttle
        self._clock = ports.clock
        self._policy = ports.policy

    async def login(
        self,
        email: str,
        password: str,
        address: str,
        *,
        previous_token: str | None = None,
        remember_me: bool = False,
    ) -> SessionGrant:
        # Call this as a top-level application operation. HTTP never wraps password
        # hashing in an ambient transaction. Admission is committed BEFORE hashing.
        try:
            normalized = normalize_identifier(email)
            validate_password(password, new_password=False)
        except IdentityValidationError:
            raise AuthenticationFailedError from None
        account_key = throttle_digest("account", normalized)
        address_key = throttle_digest("address", address or "unknown")

        async def reserve() -> int:
            return await self._throttle.reserve(
                account_key, address_key, self._clock.now()
            )

        retry = await self._uow.execute(reserve)
        if retry:
            raise LoginRateLimitedError(retry)
        candidate = await self._verifier.verify(normalized, password)
        if candidate is None:
            raise AuthenticationFailedError

        async def issue() -> SessionGrant:
            await self._accounts.lock_administration()
            current = await self._accounts.get(candidate.id)
            if (
                current is None
                or current.deleted_at is not None
                or current.version != candidate.version
                or blocked_at(current) is not None
                or credential_version(current) != credential_version(candidate)
            ):
                raise AuthenticationFailedError
            now = self._clock.now()
            if previous_token is not None and valid_token(previous_token):
                previous = await self._sessions.get_by_token(
                    token_digest(previous_token)
                )
                if previous is not None:
                    await self._sessions.revoke(previous.id, now)
                    await self._sessions.clear_csrf(previous.id)
            token, csrf = create_token(), create_token()
            session = StoredSession(
                id=uuid4(),
                user_id=current.id,
                credential_version=credential_version(current),
                created_at=now,
                last_seen_at=now,
                idle_expires_at=now
                + (
                    self._policy.remembered_timeout
                    if remember_me
                    else self._policy.idle_timeout
                ),
                absolute_expires_at=now
                + (
                    self._policy.remembered_timeout
                    if remember_me
                    else self._policy.absolute_timeout
                ),
                remember_me=remember_me,
            )
            await self._sessions.create(session, token_digest(token))
            await self._sessions.add_csrf(session.id, token_digest(csrf), now)
            await self._throttle.clear_account(account_key)
            return SessionGrant(AuthenticatedSession(session, current), token, csrf)

        with actor_context(candidate.id):
            return await self._uow.execute(issue)
