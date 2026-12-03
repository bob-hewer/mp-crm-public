"""Authenticate and execute one protected operation in the SAME transaction."""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import replace
from datetime import datetime
from hmac import compare_digest
from typing import TypeVar
from uuid import UUID

from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.access.operation_state import (
    AccessOperationState,
    prepared_access_scope,
)
from mp_crm.core.auth.errors import AuthenticationRequiredError, CsrfTokenRejectedError
from mp_crm.core.auth.i_clock import IClock
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.models import AuthenticatedSession, StoredSession
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.auth.prepared_sessions import PreparedSessions
from mp_crm.core.cache.session_auth_snapshot import PreparedSessionAuthentication
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import (
    blocked_at,
    credential_version,
    validate_blocked_at,
    validate_credential_version,
)
from mp_crm.records.models import RecordResult
from mp_crm.records.operation_scope import record_only_operation
from mp_crm.records.publication_context import (
    MetadataPublicationChangedError,
    metadata_publication_scope,
)
from mp_crm.security.auth_tokens import token_digest, valid_token

T = TypeVar("T")


def _prepared_csrf(token: str | None, digests: tuple[bytes, ...]) -> bool:
    if token is None or not valid_token(token):
        return False
    digest = token_digest(token)
    return any(compare_digest(digest, item) for item in digests)


class SessionAccess:
    def __init__(
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        sessions: ISessionRepository,
        clock: IClock,
        policy: AuthenticationPolicy,
    ) -> None:
        self._uow = uow
        self._accounts = accounts
        self._sessions = sessions
        self._clock = clock
        self._policy = policy
        self._prepared: PreparedSessions | None = None
        self._prepare_actor: (
            Callable[[PreparedSessionAuthentication], Awaitable[AccessOperationState]]
            | None
        ) = None

    def configure_prepared_reads(
        self,
        owner: PreparedSessions,
        prepare_actor: Callable[
            [PreparedSessionAuthentication], Awaitable[AccessOperationState]
        ],
    ) -> None:
        self._prepared = owner
        self._prepare_actor = prepare_actor

    async def execute(
        self,
        token: str | None,
        operation: Callable[[AuthenticatedSession], Awaitable[T]],
        *,
        csrf_token: str | None = None,
        mutation: bool = False,
        read: bool = False,
    ) -> T:
        async def authenticated(session: StoredSession, user: RecordResult | None) -> T:
            if user is None:
                raise AuthenticationRequiredError
            return await operation(AuthenticatedSession(session, user))

        return await self._execute(
            token,
            authenticated,
            full_user=True,
            csrf_token=csrf_token,
            mutation=mutation,
            read=read,
        )

    async def execute_actor(
        self,
        token: str | None,
        operation: Callable[[UUID], Awaitable[T]],
        *,
        csrf_token: str | None = None,
        mutation: bool = False,
        read: bool = False,
    ) -> T:
        async def authenticated(
            session: StoredSession, _user: RecordResult | None
        ) -> T:
            return await operation(session.user_id)

        return await self._execute(
            token,
            authenticated,
            full_user=False,
            csrf_token=csrf_token,
            mutation=mutation,
            read=read,
        )

    async def _authenticate(
        self, digest: bytes, *, full_user: bool, read: bool
    ) -> tuple[StoredSession, RecordResult | None, datetime]:
        # Read operations retain the shared IAM fence until commit. Revoke,
        # rotation and account changes use its exclusive counterpart; a row
        # lock here would unnecessarily serialize unrelated reads of one tab.
        state = (
            None
            if full_user
            else await self._sessions.get_authentication_state_by_token(
                digest, lock=not read
            )
        )
        session = (
            await self._sessions.get_by_token(digest, lock=not read)
            if full_user
            else state.session
            if state is not None
            else None
        )
        now = self._clock.now()
        if (
            session is None
            or session.revoked_at is not None
            or session.expires_at <= now
        ):
            raise AuthenticationRequiredError
        user: RecordResult | None = None
        if full_user:
            user = await self._accounts.get(session.user_id)
            if (
                user is None
                or user.deleted_at is not None
                or blocked_at(user) is not None
                or credential_version(user) != session.credential_version
            ):
                raise AuthenticationRequiredError
        elif (
            state is None
            or state.user_deleted_at is not None
            or validate_blocked_at(
                state.user_blocked_at, present=state.blocked_at_present
            )
            is not None
            or validate_credential_version(state.user_credential_version)
            != session.credential_version
        ):
            raise AuthenticationRequiredError
        return session, user, now

    async def _execute_prepared(
        self,
        digest: bytes,
        operation: Callable[[StoredSession, RecordResult | None], Awaitable[T]],
        *,
        full_user: bool,
        mutation: bool,
        csrf_token: str | None,
    ) -> T:
        deadline = asyncio.get_running_loop().time() + 1.0
        while True:
            try:
                return await self._execute_prepared_once(
                    digest,
                    operation,
                    full_user=full_user,
                    mutation=mutation,
                    csrf_token=csrf_token,
                )
            except MetadataPublicationChangedError:
                if asyncio.get_running_loop().time() >= deadline:
                    message = "Prepared authentication metadata is changing"
                    raise AccessSchemaError(message) from None
                await asyncio.sleep(0.025)

    async def _execute_prepared_once(
        self,
        digest: bytes,
        operation: Callable[[StoredSession, RecordResult | None], Awaitable[T]],
        *,
        full_user: bool,
        mutation: bool,
        csrf_token: str | None,
    ) -> T:
        owner, prepare_actor = self._prepared, self._prepare_actor
        if owner is None or prepare_actor is None:
            message = "Prepared session reader is unavailable"
            raise AccessSchemaError(message)
        now = self._clock.now()
        ready = await owner.read(digest, now=now)
        if mutation and not _prepared_csrf(csrf_token, ready.csrf_digests):
            raise CsrfTokenRejectedError
        if ready.metadata_stamp is None:
            message = "Prepared session metadata is unavailable"
            raise AccessSchemaError(message)
        state = await prepare_actor(ready)
        state.accounts[ready.user.id] = ready.user
        with (
            metadata_publication_scope(ready.metadata_stamp),
            prepared_access_scope(state),
            actor_context(ready.user.id),
        ):
            result = await operation(ready.session, ready.user if full_user else None)
        if now - ready.session.last_seen_at >= self._policy.touch_interval:
            touched = replace(
                ready.session,
                last_seen_at=now,
                idle_expires_at=min(
                    now
                    + (
                        self._policy.remembered_timeout
                        if ready.session.remember_me
                        else self._policy.idle_timeout
                    ),
                    ready.session.absolute_expires_at,
                ),
            )
            owner.queue_touch(touched)
        return result

    async def _execute(  # noqa: PLR0913 - retain flags in one shared protected kernel.
        self,
        token: str | None,
        operation: Callable[[StoredSession, RecordResult | None], Awaitable[T]],
        *,
        full_user: bool,
        csrf_token: str | None,
        mutation: bool,
        read: bool,
    ) -> T:
        if not valid_token(token) or token is None:
            raise AuthenticationRequiredError
        digest = token_digest(token)
        if read and self._prepared is not None and self._prepare_actor is not None:
            return await self._execute_prepared(
                digest,
                operation,
                full_user=full_user,
                mutation=mutation,
                csrf_token=csrf_token,
            )

        async def protected() -> T:
            # Consistent lock order with account administration and session issuance.
            # Read operations retain a shared fence until the outer transaction ends.
            await self._accounts.lock_administration()
            shared_identity = read or record_only_operation()
            session, user, now = await self._authenticate(
                digest, full_user=full_user, read=shared_identity
            )
            if mutation and (
                not valid_token(csrf_token)
                or csrf_token is None
                or not await self._sessions.has_csrf(
                    session.id, token_digest(csrf_token)
                )
            ):
                raise CsrfTokenRejectedError
            touched = now - session.last_seen_at >= self._policy.touch_interval
            if touched:
                session = replace(
                    session,
                    last_seen_at=now,
                    idle_expires_at=min(
                        now
                        + (
                            self._policy.remembered_timeout
                            if session.remember_me
                            else self._policy.idle_timeout
                        ),
                        session.absolute_expires_at,
                    ),
                )
                if not shared_identity:
                    await self._sessions.touch(session)
            with actor_context(session.user_id):
                result = await operation(session, user)
            if touched and shared_identity:
                # Do not hold the heartbeat UPDATE row lock across a slow read.
                # The shared IAM fence still protects the callback and commit.
                await self._sessions.touch(session)
            return result

        return await self._uow.execute(protected, read=read)
