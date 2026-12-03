"""Session persistence and current auth scalars inside the shared SQLAlchemy UoW."""

from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta
from typing import cast
from uuid import UUID

from sqlalchemy import delete, func, literal, select, update
from sqlalchemy.engine import RowMapping

from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.auth.models import SessionAuthenticationState, StoredSession
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.cache.session_auth_snapshot import PreparedSessionAuthentication
from mp_crm.core.identity.user_state import USER_ENTITY_KEY
from mp_crm.orm.auth.tables import AuthenticationTables, authentication_tables
from mp_crm.orm.cache_proof import current_cache_proof
from mp_crm.orm.calculations.read_snapshot import collection_snapshot
from mp_crm.orm.execution.observer import action_change, buffer_for
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.models import RecordResult, ScalarValue
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table


def _session(row: RowMapping) -> StoredSession:
    return StoredSession(
        id=cast("UUID", row["id"]),
        user_id=cast("UUID", row["user_id"]),
        credential_version=int(row["credential_version"]),
        created_at=cast("datetime", row["created_at"]),
        last_seen_at=cast("datetime", row["last_seen_at"]),
        idle_expires_at=cast("datetime", row["idle_expires_at"]),
        absolute_expires_at=cast("datetime", row["absolute_expires_at"]),
        revoked_at=cast("datetime | None", row["revoked_at"]),
        remember_me=bool(row["remember_me"]),
    )


_MAX_WARM_BATCH = 128
_SESSION_CLEANUP_BATCH = 128


class SessionRepository:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        registry: Registry,
        policy: AuthenticationPolicy,
    ) -> None:
        self._uow = uow
        self._registry = registry
        self._policy = policy
        self._after_change: Callable[[], Awaitable[None]] | None = None

    def configure_publication(
        self, after_change: Callable[[], Awaitable[None]]
    ) -> None:
        self._after_change = after_change

    def _changed(self) -> None:
        if buffer_for(self._uow.session) is not None:
            # ExecutionUnitOfWork publishes the committed identity domain once.
            # The raw callback is only for callers without that boundary.
            return
        callback = self._after_change
        marker = "mp_crm_session_publish_registered"
        if callback is not None and not self._uow.session.info.get(marker):
            set_transaction_info(self._uow.session, marker, object())
            self._uow.defer_after_success(callback)

    async def prepared_authentication_page(
        self,
        after_id: UUID | None = None,
        *,
        limit: int = 128,
        session_id: UUID | None = None,
    ) -> tuple[UUID | None, tuple[tuple[bytes, PreparedSessionAuthentication], ...]]:
        if not 1 <= limit <= _MAX_WARM_BATCH:
            message = "Session warm page size must be between 1 and 128"
            raise ValueError(message)
        session = self._uow.session
        proof = current_cache_proof(session)
        if proof is None:
            message = "Session preparation requires current fenced authority"
            raise AccessSchemaError(message)
        definition = await self._registry.get(session, USER_ENTITY_KEY)
        user = await self._registry.table(session, definition)
        tables = await self._tables()
        sessions = tables.sessions
        safe = (
            "displayName",
            "email",
            "username",
            "isSystemAdministrator",
            "blockedAt",
            "credentialVersion",
            "recordImage",
        )
        columns = [user.c[key].label("profile_" + key) for key in safe if key in user.c]
        identities = [
            identity_table.c[key].label("profile_" + key)
            for key in (
                "version",
                "created_at",
                "updated_at",
                "deleted_at",
                "created_by_user_id",
                "updated_by_user_id",
            )
        ]
        query = (
            select(sessions, *columns, *identities)
            .select_from(
                sessions.join(user, user.c.record_id == sessions.c.user_id).join(
                    identity_table, identity_table.c.id == user.c.record_id
                )
            )
            .where(
                identity_table.c.object_id == definition.id,
                sessions.c.absolute_expires_at > func.now(),
                sessions.c.idle_expires_at > func.now(),
                sessions.c.revoked_at.is_(None)
                | (sessions.c.revoked_at > func.now() - timedelta(seconds=30)),
            )
            .order_by(sessions.c.id)
            .limit(limit)
        )
        if after_id is not None:
            query = query.where(sessions.c.id > after_id)
        if session_id is not None:
            query = query.where(sessions.c.id == session_id)
        rows = tuple((await session.execute(query)).mappings())
        if not rows:
            return None, ()
        csrf: dict[UUID, list[bytes]] = {row["id"]: [] for row in rows}
        for row in (
            await session.execute(
                select(tables.csrf.c.session_id, tables.csrf.c.token_hash).where(
                    tables.csrf.c.session_id.in_(csrf)
                )
            )
        ).mappings():
            csrf[row["session_id"]].append(row["token_hash"])
        result: list[tuple[bytes, PreparedSessionAuthentication]] = []
        for row in rows:
            stored = _session(row)
            profile = RecordResult(
                "User",
                stored.user_id,
                row["profile_version"],
                row["profile_created_at"],
                row["profile_updated_at"],
                row["profile_deleted_at"],
                cast(
                    "dict[str, ScalarValue]",
                    {
                        key: row["profile_" + key]
                        for key in safe
                        if "profile_" + key in row
                    },
                ),
                model_revision=proof.metadata_stamp.source_revision,
                created_by=row["profile_created_by_user_id"],
                updated_by=row["profile_updated_by_user_id"],
            )
            result.append(
                (
                    row["token_hash"],
                    PreparedSessionAuthentication(
                        stored,
                        profile,
                        tuple(csrf[stored.id]),
                        proof.metadata_stamp,
                        proof.policy_revision,
                        proof.access_schema_revision,
                    ),
                )
            )
        return rows[-1]["id"], tuple(result)

    async def persist_prepared_touch(
        self, value: StoredSession
    ) -> tuple[bytes, StoredSession] | None:
        table = (await self._tables()).sessions
        row = (
            (
                await self._uow.session.execute(
                    update(table)
                    .where(
                        table.c.id == value.id,
                        table.c.revoked_at.is_(None),
                        table.c.absolute_expires_at > func.now(),
                        # The request sampled an active session. Processing may occur
                        # later, but an already-expired session cannot be resurrected.
                        table.c.idle_expires_at >= value.last_seen_at,
                        table.c.credential_version == value.credential_version,
                    )
                    .values(
                        last_seen_at=func.greatest(
                            table.c.last_seen_at, value.last_seen_at
                        ),
                        idle_expires_at=func.least(
                            table.c.absolute_expires_at,
                            func.greatest(
                                table.c.idle_expires_at, value.idle_expires_at
                            ),
                        ),
                    )
                    .returning(table)
                )
            )
            .mappings()
            .one_or_none()
        )
        return None if row is None else (row["token_hash"], _session(row))

    async def _tables(self) -> AuthenticationTables:
        session = self._uow.session
        definition = await self._registry.get(session, USER_ENTITY_KEY)
        user = await self._registry.table(session, definition)
        cached = user.info.get("mp_crm_auth_query_tables")
        if isinstance(cached, AuthenticationTables):
            return cached
        tables = authentication_tables(user)
        # The query-only applied Table owns the current transaction/generation.
        # DDL continues to use fresh authentication_tables descriptors.
        user.info["mp_crm_auth_query_tables"] = tables
        return tables

    async def create(self, session: StoredSession, token_hash: bytes) -> None:
        self._changed()
        table = (await self._tables()).sessions
        # Absolute expiry cannot be renewed. Reuse its index and let the FK
        # remove CSRF rows; skip sessions locked by concurrent authentication.
        expired = (
            select(table.c.id)
            .where(table.c.absolute_expires_at <= session.created_at)
            .order_by(table.c.absolute_expires_at, table.c.id)
            .limit(_SESSION_CLEANUP_BATCH)
            .with_for_update(skip_locked=True)
        )
        await self._uow.session.execute(delete(table).where(table.c.id.in_(expired)))
        await self._uow.session.execute(
            table.insert().values(
                id=session.id,
                user_id=session.user_id,
                token_hash=token_hash,
                credential_version=session.credential_version,
                created_at=session.created_at,
                last_seen_at=session.last_seen_at,
                idle_expires_at=session.idle_expires_at,
                absolute_expires_at=session.absolute_expires_at,
                revoked_at=None,
                remember_me=session.remember_me,
            )
        )
        action_change(
            self._uow.session,
            "auth.login",
            "User",
            session.user_id,
            {"sessionId": str(session.id)},
        )

    async def get_by_token(
        self, token_hash: bytes, *, lock: bool = True
    ) -> StoredSession | None:
        table = (await self._tables()).sessions
        statement = select(table).where(table.c.token_hash == token_hash)
        if lock:
            statement = statement.with_for_update()
        result = await self._uow.session.execute(statement)
        row = result.mappings().one_or_none()
        return None if row is None else _session(row)

    async def get_authentication_state_by_token(
        self, token_hash: bytes, *, lock: bool = True
    ) -> SessionAuthenticationState | None:
        session = self._uow.session
        definition = await self._registry.get(session, USER_ENTITY_KEY)
        user = await self._registry.table(session, definition)
        sessions = (await self._tables()).sessions
        blocked = user.c.get("blockedAt")
        credential = user.c.get("credentialVersion")
        statement = (
            select(
                *[column for column in sessions.c if column.name != "token_hash"],
                (blocked if blocked is not None else literal(None)).label(
                    "user_blocked_at"
                ),
                (credential if credential is not None else literal(None)).label(
                    "user_credential_version"
                ),
                identity_table.c.deleted_at.label("user_deleted_at"),
            )
            .select_from(
                sessions.join(user, user.c.record_id == sessions.c.user_id).join(
                    identity_table, identity_table.c.id == user.c.record_id
                )
            )
            .where(
                sessions.c.token_hash == token_hash,
                identity_table.c.object_id == definition.id,
            )
        )
        if lock:
            # Account mutations already use the IAM fence. Do not serialize
            # unrelated User reads by locking the joined account/identity rows.
            statement = statement.with_for_update(of=sessions)
        result = await session.execute(statement)
        row = result.mappings().one_or_none()
        if row is None:
            return None
        return SessionAuthenticationState(
            session=_session(row),
            user_deleted_at=cast("datetime | None", row["user_deleted_at"]),
            user_blocked_at=row["user_blocked_at"],
            user_credential_version=row["user_credential_version"],
            blocked_at_present=blocked is not None,
        )

    async def touch(self, session: StoredSession) -> None:
        if collection_snapshot(self._uow.session):

            async def persist() -> None:
                await self._uow.execute(lambda: self.persist_prepared_touch(session))

            self._uow.defer_after_success(persist)
            return
        table = (await self._tables()).sessions
        await self._uow.session.execute(
            update(table)
            .where(table.c.id == session.id)
            .values(
                # Concurrent read operations may arrive with different clock
                # samples. A delayed older heartbeat must never shorten either
                # stored deadline, nor extend the absolute session lifetime.
                last_seen_at=func.greatest(table.c.last_seen_at, session.last_seen_at),
                idle_expires_at=func.least(
                    table.c.absolute_expires_at,
                    func.greatest(table.c.idle_expires_at, session.idle_expires_at),
                ),
            )
        )

    async def replace_token(self, session_id: UUID, token_hash: bytes) -> None:
        self._changed()
        table = (await self._tables()).sessions
        user_id = await self._uow.session.scalar(
            update(table)
            .where(table.c.id == session_id)
            .values(token_hash=token_hash)
            .returning(table.c.user_id),
        )
        if user_id is not None:
            action_change(
                self._uow.session,
                "auth.rotate",
                "User",
                user_id,
                {"sessionId": str(session_id)},
            )

    async def revoke(self, session_id: UUID, now: datetime) -> None:
        self._changed()
        table = (await self._tables()).sessions
        user_id = await self._uow.session.scalar(
            update(table)
            .where(table.c.id == session_id, table.c.revoked_at.is_(None))
            .values(revoked_at=now)
            .returning(table.c.user_id),
        )
        if user_id is not None:
            action_change(
                self._uow.session,
                "auth.revoke",
                "User",
                user_id,
                {"sessionId": str(session_id)},
            )

    async def add_csrf(self, session_id: UUID, digest: bytes, now: datetime) -> None:
        self._changed()
        table = (await self._tables()).csrf
        await self._uow.session.execute(
            table.insert().values(
                session_id=session_id,
                token_hash=digest,
                created_at=now,
            )
        )
        # The session is locked by the caller. Keep the just-issued token even
        # when a test clock or a fast batch produces equal created_at values.
        obsolete = (
            select(table.c.token_hash)
            .where(
                table.c.session_id == session_id,
                table.c.token_hash != digest,
            )
            .order_by(table.c.created_at.desc(), table.c.token_hash.desc())
            .offset(self._policy.csrf_token_limit - 1)
        )
        await self._uow.session.execute(
            delete(table).where(
                table.c.session_id == session_id,
                table.c.token_hash.in_(obsolete),
            )
        )

        action_change(
            self._uow.session, "auth.csrf", "User", None, {"sessionId": str(session_id)}
        )

    async def has_csrf(self, session_id: UUID, digest: bytes) -> bool:
        table = (await self._tables()).csrf
        result = await self._uow.session.execute(
            select(table.c.session_id).where(
                table.c.session_id == session_id,
                table.c.token_hash == digest,
            )
        )
        return result.scalar_one_or_none() is not None

    async def clear_csrf(self, session_id: UUID) -> None:
        self._changed()
        table = (await self._tables()).csrf
        await self._uow.session.execute(
            delete(table).where(table.c.session_id == session_id)
        )

        action_change(
            self._uow.session, "auth.csrf", "User", None, {"sessionId": str(session_id)}
        )
