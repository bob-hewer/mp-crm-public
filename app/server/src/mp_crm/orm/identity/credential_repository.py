"""SQLAlchemy handles private credentials only; User uses the record API."""

from datetime import UTC, datetime
from typing import cast
from uuid import UUID

from sqlalchemy import Table, func, select, update

from mp_crm.core.identity.errors import IdentityConflictError
from mp_crm.core.identity.user_state import USER_ENTITY_KEY
from mp_crm.orm.cache_proof import RuntimeCacheProof
from mp_crm.orm.calculations.locking import is_read_operation
from mp_crm.orm.calculations.operation_locks import scoped_records
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.identity.tables import ADMINISTRATION_LOCK, identity_tables
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry


class CredentialRepository:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        registry: Registry,
        *,
        cache_proof: RuntimeCacheProof | None = None,
    ) -> None:
        self._uow = uow
        self._registry = registry
        self._cache_proof = cache_proof

    async def _table(self) -> Table:
        session = self._uow.session
        definition = await self._registry.get(session, USER_ENTITY_KEY)
        user = await self._registry.table(session, definition)
        cached = user.info.get("mp_crm_identity_credential_query_table")
        if isinstance(cached, Table):
            return cast("Table", cached)
        _, credentials = identity_tables(user)
        # Query descriptors follow the applied Table's transaction/generation.
        # DDL callers retain their fresh identity_tables construction.
        user.info["mp_crm_identity_credential_query_table"] = credentials
        return credentials

    async def lock_administration(self) -> None:
        if self._cache_proof is not None:
            await self._cache_proof.lock_administration(
                self._uow.session,
                shared=is_read_operation(self._uow.session)
                or scoped_records(self._uow.session),
            )
            return
        lock = (
            func.pg_advisory_xact_lock_shared
            if is_read_operation(self._uow.session) or scoped_records(self._uow.session)
            else func.pg_advisory_xact_lock
        )
        await self._uow.session.execute(select(lock(ADMINISTRATION_LOCK)))

    async def get_hash(self, user_id: UUID) -> str | None:
        table = await self._table()
        result = await self._uow.session.execute(
            select(table.c.password_hash).where(table.c.user_id == user_id),
        )
        value = result.scalar_one_or_none()
        return None if value is None else str(value)

    async def insert(self, user_id: UUID, password_hash: str) -> None:
        table = await self._table()
        await self._uow.session.execute(
            table.insert().values(
                user_id=user_id,
                password_hash=password_hash,
                changed_at=datetime.now(UTC),
            ),
        )
        action_change(
            self._uow.session, "identity.credential_created", "User", user_id, {}
        )

    async def replace(self, user_id: UUID, password_hash: str) -> None:
        table = await self._table()
        result = await self._uow.session.execute(
            update(table)
            .where(table.c.user_id == user_id)
            .values(password_hash=password_hash, changed_at=datetime.now(UTC))
            .returning(table.c.user_id),
        )
        if result.scalar_one_or_none() is None:
            message = "Account has no credential; password reset made no changes"
            raise IdentityConflictError(message)
        action_change(self._uow.session, "identity.password_reset", "User", user_id, {})
