"""Resume, rotate and revoke an authenticated session without changing User schema."""

from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.models import (
    AuthenticatedSession,
    SessionDescription,
    SessionGrant,
)
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.records.models import RecordResult
from mp_crm.records.operation_scope import record_operation
from mp_crm.security.auth_tokens import create_token, token_digest


class SessionLifecycle:
    def __init__(
        self,
        access: SessionAccess,
        sessions: ISessionRepository,
        clock: IClock,
    ) -> None:
        self._access = access
        self._sessions = sessions
        self._clock = clock

    async def describe(self, token: str | None) -> SessionDescription:
        async def describe(context: AuthenticatedSession) -> SessionDescription:
            csrf = create_token()
            await self._sessions.add_csrf(
                context.session.id, token_digest(csrf), self._clock.now()
            )
            return SessionDescription(context, csrf)

        return await self._access.execute(token, describe)

    async def me(self, token: str | None) -> RecordResult:
        async def read(context: AuthenticatedSession) -> RecordResult:
            return context.user

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._access.execute(token, read, read=True)

    async def rotate(self, token: str | None, csrf_token: str | None) -> SessionGrant:
        async def rotate(context: AuthenticatedSession) -> SessionGrant:
            new_token, csrf = create_token(), create_token()
            await self._sessions.replace_token(
                context.session.id, token_digest(new_token)
            )
            await self._sessions.clear_csrf(context.session.id)
            await self._sessions.add_csrf(
                context.session.id, token_digest(csrf), self._clock.now()
            )
            # The absolute deadline is NOT extended by token rotation.
            return SessionGrant(context, new_token, csrf)

        return await self._access.execute(
            token, rotate, csrf_token=csrf_token, mutation=True
        )

    async def logout(self, token: str | None, csrf_token: str | None) -> None:
        async def revoke(context: AuthenticatedSession) -> None:
            await self._sessions.revoke(context.session.id, self._clock.now())
            await self._sessions.clear_csrf(context.session.id)

        await self._access.execute(token, revoke, csrf_token=csrf_token, mutation=True)
