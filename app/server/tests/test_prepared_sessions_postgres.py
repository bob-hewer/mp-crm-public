"""Source session preparation remains transactional and batches CSRF with profiles."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast
from unittest.mock import AsyncMock, patch

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.auth.errors import AuthenticationRequiredError
from mp_crm.core.auth.i_session_repository import ISessionRepository
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.orm.auth.prepared_runtime import PreparedAuthRuntime
from mp_crm.orm.cache_proof import RuntimeCacheProof
from mp_crm.orm.cache_revision_observer import CacheRevisionObserver
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.metadata_publication import MetadataPublication
from mp_crm.records.registry import Registry
from mp_crm.security.auth_tokens import token_digest
from tests.test_auth_postgres import COOKIE, login_client, run_http_scenario
from tests.test_metadata_publication_postgres import setup

if TYPE_CHECKING:
    from uuid import UUID

    import httpx

    from mp_crm.core.cache.session_auth_snapshot import PreparedSessionAuthentication
    from mp_crm.orm.auth.session_repository import SessionRepository
    from tests.test_identity_postgres import IdentityHarness


def test_session_source_page_and_publication_callbacks_commit_only() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await login_client(client)
        proof = await harness.container.get(RuntimeCacheProof)
        await proof.prepare(harness.database.engine)
        accounts = await harness.container.get(IAccountRepository)
        uow = await harness.container.get(IUnitOfWork)
        repository = cast(
            "SessionRepository", await harness.container.get(ISessionRepository)
        )
        callback = AsyncMock()
        repository.configure_publication(callback)

        async def read() -> tuple[
            UUID | None, tuple[tuple[bytes, PreparedSessionAuthentication], ...]
        ]:
            await accounts.lock_administration()
            return await repository.prepared_authentication_page(limit=1)

        cursor, page = await uow.execute(read, read=True)
        assert cursor is not None
        assert len(page) == 1
        digest, value = page[0]
        assert len(digest) == len(b"x" * 32)
        assert value.metadata_stamp is not None
        assert value.policy_revision is not None
        assert value.csrf_digests

        async def rollback() -> None:
            await accounts.lock_administration()
            await repository.clear_csrf(value.session.id)
            message = "rollback"
            raise ValueError(message)

        with pytest.raises(ValueError, match="rollback"):
            await uow.execute(rollback)
        callback.assert_not_awaited()

        async def commit() -> None:
            await accounts.lock_administration()
            await repository.clear_csrf(value.session.id)
            await repository.add_csrf(
                value.session.id, b"z" * 32, value.session.created_at
            )

        await uow.execute(commit)
        # The execution boundary owns publication; a raw transaction still uses
        # the repository callback once, only after a successful commit.
        callback.assert_not_awaited()
        raw_uow = await harness.container.get(SqlAlchemyUnitOfWork)
        await raw_uow.execute(commit)
        callback.assert_awaited_once()
        _, page = await uow.execute(read, read=True)
        assert page[0][1].csrf_digests == (b"z" * 32,)

    run_http_scenario(scenario)


def test_prepared_runtime_sql_free_read_and_source_revocation() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        await login_client(client)
        token = client.cookies.get(COOKIE)
        assert token is not None
        backend, cache, store, _ = setup(harness)
        registry = Registry()
        metadata = MetadataPublication(registry, harness.database.engine, cache, store)
        observer = CacheRevisionObserver(harness.database.engine)
        authorizer = await harness.container.get(RecordAuthorization)
        runtime = PreparedAuthRuntime(
            harness.database.engine,
            cache,
            store,
            metadata,
            await harness.container.get(AuthenticationPolicy),
            authorizer,
            payload_ttl_seconds=3,
        )
        runtime.configure_revision_reader(observer.current)
        try:
            await observer.start()
            metadata.configure_revision_reader(observer.current)
            await metadata.start()
            await runtime.start()
            value = await runtime.sessions.read(
                token_digest(token), now=datetime.now(UTC)
            )
            with patch.object(
                authorizer, "warm_prepared_actor", side_effect=AssertionError
            ):
                state = await runtime.sessions.prepare_actor(value)
                assert state.plans
                await runtime.refresh()
                await asyncio.sleep(3.1)
                renewed = await runtime.sessions.read(
                    token_digest(token), now=datetime.now(UTC)
                )
                assert renewed.session.id == value.session.id
            repository = cast(
                "SessionRepository", await harness.container.get(ISessionRepository)
            )
            accounts = await harness.container.get(IAccountRepository)
            uow = await harness.container.get(IUnitOfWork)

            async def revoke() -> None:
                await accounts.lock_administration()
                await repository.revoke(value.session.id, datetime.now(UTC))

            await uow.execute(revoke)
            await runtime.changed()
            with pytest.raises(AuthenticationRequiredError):
                await runtime.sessions.read(token_digest(token), now=datetime.now(UTC))
        finally:
            await runtime.close()
            await observer.close()
            await metadata.close()
            await registry.close()
            await backend.close()

    run_http_scenario(scenario, timeout=60)
