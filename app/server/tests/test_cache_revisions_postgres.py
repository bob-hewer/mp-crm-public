"""Durable producer revisions coalesce atomically and roll back with changes."""

from __future__ import annotations

import asyncio
import json
from contextlib import AsyncExitStack, asynccontextmanager
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import event, func, select, text

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.execution.changes import Change, ChangeBuffer
from mp_crm.core.execution.context import ensure_context
from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.orm.cache_revision_observer import CacheRevisionObserver
from mp_crm.orm.database import Database
from mp_crm.orm.execution.cache_revisions import (
    CACHE_DOMAINS,
    bump_revisions,
    domains_for_changes,
    read_revisions,
)
from mp_crm.orm.execution.journal import persist_changes
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.execution.tables import (
    SCHEMA_REVISION,
    marker,
)
from tests.execution_support import ExpectedRollbackError, context
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

    from mp_crm.orm.execution.cache_revisions import CacheDomain
    from tests.test_identity_postgres import IdentityHarness

UNRESERVED_POOL_SIZE = 2


@pytest.mark.parametrize(
    ("event", "object_key", "target", "expected"),
    [
        ("record.read", "User", None, set[str]()),
        ("record.update", "Customer", None, set[str]()),
        ("relation.link", "Customer", "User", set[str]()),
        ("relation.unlink", "User", "Customer", set[str]()),
        ("record.archive", "User", None, {"identity", "preferences"}),
        ("record.update", "Role", None, {"identity"}),
        ("relation.link", "User", "Group", {"identity"}),
        ("auth.csrf", "User", None, {"identity"}),
        ("auth.rotate", "User", None, {"identity"}),
        ("access.policy", "Role", None, {"identity"}),
        ("schema.publish", "Schema", None, {"metadata", "ui"}),
        ("layout.reset", "Customer", None, {"ui"}),
        ("configuration.publish", "Configuration", None, {"ui"}),
        ("workflow.draft_saved", "Workflow", None, set[str]()),
        ("workflow.published", "Workflow", None, {"workflow"}),
        ("ui.preferences.update", "User", None, {"preferences"}),
    ],
)
def test_exact_revision_domains(
    event: str, object_key: str, target: str | None, expected: set[str]
) -> None:
    change = Change(
        event, object_key, uuid4(), json.dumps({"targetKey": target}), context(uuid4())
    )
    assert domains_for_changes((change,)) == frozenset(expected)


@pytest.mark.integration
def test_execution_schema_verification_preserves_cache_revisions() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with harness.database.engine.begin() as connection:
            assert await connection.scalar(select(marker.c.revision)) == SCHEMA_REVISION
            seeded = await read_revisions(connection)
            assert seeded.keys() == CACHE_DOMAINS
            await bump_revisions(connection, frozenset({"metadata"}))
            before = await read_revisions(connection)
            assert before == seeded | {"metadata": seeded["metadata"] + 1}
            assert not await ExecutionSchema.install(connection)
            assert await read_revisions(connection) == before

    run_identity_scenario(scenario)


@pytest.mark.integration
def test_revision_journal_transaction_dedupe_rollback_and_concurrency() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        engine = harness.database.engine
        async with engine.connect() as connection:
            before = await read_revisions(connection)
        with ensure_context():
            buffer = ChangeBuffer()
            buffer.action("workflow.published", "Workflow", uuid4(), {})
            buffer.action("workflow.published", "Workflow", uuid4(), {})
            buffer.action("auth.csrf", "User", None, {})
        async with engine.begin() as connection:
            await persist_changes(connection, buffer, SubscriptionRegistry(()))
            await bump_revisions(connection, ("workflow", "identity"))
            actual = await read_revisions(connection)
            assert actual == before | {
                "workflow": before["workflow"] + 1,
                "identity": before["identity"] + 1,
            }

        async def rollback() -> None:
            async with engine.begin() as connection:
                await bump_revisions(connection, CACHE_DOMAINS)
                raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await rollback()

        async def increment() -> None:
            async with engine.begin() as connection:
                nested = await connection.begin_nested()
                await bump_revisions(connection, ("workflow",))
                await nested.rollback()
                await bump_revisions(connection, ("workflow",))
                await bump_revisions(connection, ("workflow",))

        count = 10
        await asyncio.gather(*(increment() for _ in range(count)))
        async with engine.connect() as connection:
            assert await read_revisions(connection) == actual | {
                "workflow": actual["workflow"] + count
            }

    run_identity_scenario(scenario)


@pytest.mark.integration
def test_revision_observer_samples_committed_changes_without_waiting_for_poll() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = CacheRevisionObserver(harness.database.engine, capacity=3)
        with patch("mp_crm.orm.cache_revision_observer._INTERVAL_SECONDS", 60):
            await owner.start()
            try:
                before = await owner.current()
                async with harness.database.engine.begin() as connection:
                    await bump_revisions(connection, ("identity",))

                async with asyncio.timeout(1):
                    await owner.after_commit()
                assert (await owner.current())["identity"] == before["identity"] + 1
            finally:
                await owner.close()

    run_identity_scenario(scenario)


@pytest.mark.integration
def test_revision_observer_current_never_queries_and_expires_on_failure() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = CacheRevisionObserver(harness.database.engine)
        with pytest.raises(ConfigurationUnavailableError):
            await owner.current()
        await owner.start()
        try:
            first = await owner.current()
            with patch(
                "mp_crm.orm.cache_revision_observer.read_revisions",
                side_effect=ExecutionSchemaError,
            ):
                assert await owner.current() == first
                await asyncio.sleep(0.6)
                with pytest.raises(ConfigurationUnavailableError):
                    await owner.current()
            await asyncio.sleep(0.3)
            assert await owner.current() == first
        finally:
            await owner.close()
        with pytest.raises(ConfigurationUnavailableError):
            await owner.current()

    run_identity_scenario(scenario)


@pytest.mark.integration
def test_revision_sampling_does_not_hold_a_database_transaction() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = CacheRevisionObserver(harness.database.engine)
        async with harness.database.engine.connect() as inspection:
            expected = await read_revisions(inspection)

            async def observed_read(
                connection: AsyncConnection,
            ) -> dict[CacheDomain, int]:
                result = await read_revisions(connection)
                pid = await connection.scalar(select(func.pg_backend_pid()))
                state = (
                    await inspection.execute(
                        text(
                            "SELECT state, xact_start FROM pg_stat_activity "
                            "WHERE pid = :pid"
                        ),
                        {"pid": pid},
                    )
                ).one()
                assert tuple(state) == ("idle", None)
                return result

            with patch(
                "mp_crm.orm.cache_revision_observer.read_revisions",
                side_effect=observed_read,
            ):
                await owner.start()
                try:
                    assert await owner.current() == expected
                finally:
                    await owner.close()
            # Ordinary borrowers still enter normal transactions after sampling.
            async with harness.database.engine.connect() as ordinary:
                pid = await ordinary.scalar(select(func.pg_backend_pid()))
                await inspection.execute(text("SELECT pg_stat_clear_snapshot()"))
                state = await inspection.scalar(
                    text("SELECT state FROM pg_stat_activity WHERE pid = :pid"),
                    {"pid": pid},
                )
                assert state == "idle in transaction"

    run_identity_scenario(scenario)


@pytest.mark.integration
def test_observer_shutdown_drains_an_active_database_read() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = CacheRevisionObserver(harness.database.engine)
        entered, resume = asyncio.Event(), asyncio.Event()
        completed = False

        async def read(connection: AsyncConnection) -> dict[CacheDomain, int]:
            nonlocal completed
            entered.set()
            await resume.wait()
            result = await read_revisions(connection)
            completed = True
            return result

        await owner.start()
        try:
            with patch("mp_crm.orm.cache_revision_observer.read_revisions", read):
                await asyncio.wait_for(entered.wait(), timeout=3)
                shutdown = asyncio.create_task(owner.close())
                await asyncio.sleep(0)
                resume.set()
                await shutdown
                assert completed
        finally:
            resume.set()
            await owner.close()

    run_identity_scenario(scenario)


@pytest.mark.integration
def test_delayed_healthy_owner_serves_fresh_revision_to_waiting_requests() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = CacheRevisionObserver(harness.database.engine, capacity=3)
        entered, resume = asyncio.Event(), asyncio.Event()
        await owner.start()
        try:
            before = await owner.current()
            async with harness.database.engine.begin() as connection:
                await bump_revisions(connection, ("workflow",))

            async def delayed(connection: AsyncConnection) -> dict[CacheDomain, int]:
                entered.set()
                await resume.wait()
                return await read_revisions(connection)

            with patch(
                "mp_crm.orm.cache_revision_observer.read_revisions", side_effect=delayed
            ) as read:
                await asyncio.wait_for(entered.wait(), timeout=3)
                await asyncio.sleep(0.28)
                requests = asyncio.gather(owner.current(), owner.current())
                await asyncio.sleep(0)
                resume.set()
                for fresh in await requests:
                    assert fresh["workflow"] == before["workflow"] + 1
                assert read.await_count == 1
        finally:
            resume.set()
            await owner.close()

    run_identity_scenario(scenario)


@pytest.mark.integration
@pytest.mark.parametrize("capacity", [2, 3])
def test_observer_connection_loss_expires_then_recovers_from_fresh_sql(
    capacity: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        owner = CacheRevisionObserver(harness.database.engine, capacity=capacity)
        entered, resume = asyncio.Event(), asyncio.Event()
        blocked_pid: int | None = None
        block_next = False

        async def read(connection: AsyncConnection) -> dict[CacheDomain, int]:
            nonlocal block_next, blocked_pid
            if block_next:
                block_next = False
                pid = await connection.scalar(select(func.pg_backend_pid()))
                assert isinstance(pid, int)
                blocked_pid = pid
                entered.set()
                await resume.wait()
            return await read_revisions(connection)

        with patch(
            "mp_crm.orm.cache_revision_observer.read_revisions", side_effect=read
        ):
            await owner.start()
            try:
                before = await owner.current()
                block_next = True
                await asyncio.wait_for(entered.wait(), timeout=5)
                assert blocked_pid is not None
                async with harness.database.engine.begin() as connection:
                    assert await connection.scalar(
                        select(func.pg_terminate_backend(blocked_pid))
                    )
                    await bump_revisions(connection, ("workflow",))
                await asyncio.sleep(0.6)
                with pytest.raises(ConfigurationUnavailableError):
                    await owner.current()
                resume.set()
                async with asyncio.timeout(5):
                    while True:
                        try:
                            after = await owner.current()
                        except ConfigurationUnavailableError:
                            await asyncio.sleep(0.05)
                        else:
                            assert after["workflow"] == before["workflow"] + 1
                            break
            finally:
                resume.set()
                await owner.close()

    run_identity_scenario(scenario)


@pytest.mark.integration
@pytest.mark.parametrize("capacity", [2, 3])
def test_observer_reservation_preserves_small_pool_capacity_and_releases_isolation(
    capacity: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        database = Database(
            harness.settings.model_copy(
                update={"database_pool_size": capacity, "database_max_overflow": 0}
            )
        )
        owner = CacheRevisionObserver(database.engine, capacity=capacity)
        presence = RuntimeAdmission(database.engine, capacity=capacity)
        checkouts: list[object] = []
        sampled = asyncio.Event()
        reads = 0
        target = 3

        def checkout(dbapi: object, _record: object, _proxy: object) -> None:
            checkouts.append(dbapi)

        async def read(connection: AsyncConnection) -> dict[CacheDomain, int]:
            nonlocal reads
            result = await read_revisions(connection)
            reads += 1
            if reads >= target:
                sampled.set()
            return result

        engine = database.engine.sync_engine
        event.listen(engine, "checkout", checkout)
        try:
            with patch(
                "mp_crm.orm.cache_revision_observer.read_revisions", side_effect=read
            ):
                await owner.start()
                await presence.start()
                await asyncio.wait_for(sampled.wait(), timeout=5)
                checkouts.clear()
                samples_after_warmup = 2
                target = reads + samples_after_warmup
                sampled.clear()
                await asyncio.wait_for(sampled.wait(), timeout=5)
                if capacity > UNRESERVED_POOL_SIZE:
                    assert not checkouts
                else:
                    assert len(checkouts) == samples_after_warmup
                # Even with presence/observer active, an ordinary operation fits.
                async with asyncio.timeout(2):
                    async with database.engine.begin() as connection:
                        await presence.validate(connection)
                        assert await connection.scalar(select(func.current_schema()))
                await owner.close()
                await presence.close()
                await assert_pool_is_transactional(database, harness, capacity)
        finally:
            await owner.close()
            await presence.close()
            event.remove(engine, "checkout", checkout)
            await database.close()

    run_identity_scenario(scenario)


async def assert_pool_is_transactional(
    database: Database, harness: IdentityHarness, capacity: int
) -> None:
    """Borrow every slot; owner autocommit must not leak to ordinary writers."""
    async with AsyncExitStack() as loans:
        pids: list[int] = []
        for _ in range(capacity):
            connection = await loans.enter_async_context(database.engine.connect())
            pid = await connection.scalar(select(func.pg_backend_pid()))
            assert isinstance(pid, int)
            pids.append(pid)
        async with harness.database.engine.connect() as inspection:
            states = (
                (
                    await inspection.execute(
                        text(
                            "SELECT state FROM pg_stat_activity WHERE pid = ANY(:pids)"
                        ),
                        {"pids": pids},
                    )
                )
                .scalars()
                .all()
            )
        assert states == ["idle in transaction"] * capacity


@pytest.mark.integration
@pytest.mark.parametrize("capacity", [2, 3])
def test_slow_observer_checkout_waits_for_fresh_revision(capacity: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        engine = harness.database.engine
        owner = CacheRevisionObserver(engine, capacity=capacity)
        connect = type(engine).connect
        entered = asyncio.Event()
        resume = asyncio.Event()
        delay_next = True

        @asynccontextmanager
        async def delayed_connect(
            instance: AsyncEngine,
        ) -> AsyncGenerator[AsyncConnection]:
            nonlocal delay_next
            if instance is engine and delay_next:
                delay_next = False
                entered.set()
                await resume.wait()
            async with connect(instance) as connection:
                yield connection

        await owner.start()
        try:
            before = await owner.current()
            with patch.object(type(engine), "connect", delayed_connect):
                await asyncio.wait_for(entered.wait(), timeout=3)
                async with connect(engine) as connection, connection.begin():
                    await bump_revisions(connection, ("workflow",))

                # Exceed the previous checkout timeout and freshness limit.
                await asyncio.sleep(0.65)

                pending = asyncio.create_task(owner.current())
                try:
                    # An expired revision must not be returned while SQL
                    # has not yet observed the committed change.
                    with pytest.raises(TimeoutError):
                        await asyncio.wait_for(asyncio.shield(pending), timeout=0.05)

                    resume.set()
                    fresh = await asyncio.wait_for(pending, timeout=3)
                    assert fresh["workflow"] == before["workflow"] + 1
                finally:
                    resume.set()
                    await asyncio.gather(pending, return_exceptions=True)
        finally:
            resume.set()
            await owner.close()

    run_identity_scenario(scenario)
