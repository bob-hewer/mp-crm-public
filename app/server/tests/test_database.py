"""Real PostgreSQL transaction and readiness integration tests."""

from __future__ import annotations

import asyncio
import os
from contextlib import suppress
from typing import TYPE_CHECKING

import pytest
from fastapi import status
from sqlalchemy import text

from mp_crm.core.config import Settings
from mp_crm.core.contracts import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    NestedOperationFailedError,
)
from mp_crm.orm import Database, SqlAlchemyUnitOfWork
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    import httpx

    from tests.test_identity_postgres import IdentityHarness

TEST_DATABASE_ENV = "MP_CRM_TEST_DATABASE_URL"
PARALLEL_OPERATION_COUNT = 2


class ExpectedOperationError(RuntimeError):
    """Deliberate test operation failure."""


def database_url() -> str:
    """Return only the explicitly configured disposable test database."""
    value = os.environ.get(TEST_DATABASE_ENV)
    if value is None:
        pytest.skip(f"{TEST_DATABASE_ENV} is required for PostgreSQL integration tests")
    return value


def run_scenario[T](
    scenario: Callable[[Database, SqlAlchemyUnitOfWork], Awaitable[T]],
    *,
    pool_size: int = 2,
) -> T:
    """Run a scenario with an independent engine and clean service table."""

    async def run() -> T:
        settings = Settings.model_validate(
            {
                "env": "test",
                "database_url": database_url(),
                "database_pool_size": pool_size,
                "database_max_overflow": 0,
                "database_pool_timeout_seconds": 2,
            },
        )
        database = Database(settings)
        try:
            async with database.engine.begin() as connection:
                await connection.execute(
                    text(
                        "CREATE TABLE IF NOT EXISTS m02_transaction_probe ("
                        "id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, "
                        "value text NOT NULL)",
                    ),
                )
                await connection.execute(text("TRUNCATE m02_transaction_probe"))
            return await scenario(
                database,
                SqlAlchemyUnitOfWork(database.session_factory),
            )
        finally:
            async with database.engine.begin() as connection:
                await connection.execute(text("DROP TABLE m02_transaction_probe"))
            await database.close()

    return asyncio.run(run())


async def insert(uow: SqlAlchemyUnitOfWork, value: str) -> None:
    """Insert through the active operation-scoped SQLAlchemy session."""
    await uow.session.execute(
        text("INSERT INTO m02_transaction_probe (value) VALUES (:value)"),
        {"value": value},
    )


async def saved_values(database: Database) -> list[str]:
    """Read committed state through a new independent connection."""
    async with database.engine.connect() as connection:
        result = await connection.execute(
            text("SELECT value FROM m02_transaction_probe ORDER BY id"),
        )
        return list(result.scalars())


@pytest.mark.integration
def test_two_writes_commit_together() -> None:
    async def scenario(database: Database, uow: SqlAlchemyUnitOfWork) -> None:
        async def operation() -> None:
            await insert(uow, "first")
            await insert(uow, "second")

        await uow.execute(operation)
        assert await saved_values(database) == ["first", "second"]

    run_scenario(scenario)


@pytest.mark.integration
def test_exception_rolls_back_every_write() -> None:
    async def scenario(database: Database, uow: SqlAlchemyUnitOfWork) -> None:
        async def operation() -> None:
            await insert(uow, "not-committed")
            raise ExpectedOperationError

        with pytest.raises(ExpectedOperationError):
            await uow.execute(operation)
        assert await saved_values(database) == []

    run_scenario(scenario)


@pytest.mark.integration
def test_outer_failure_rolls_back_successful_nested_operation() -> None:
    async def scenario(database: Database, uow: SqlAlchemyUnitOfWork) -> None:
        async def outer() -> None:
            await uow.execute(lambda: insert(uow, "nested"))
            await insert(uow, "outer")
            raise ExpectedOperationError

        with pytest.raises(ExpectedOperationError):
            await uow.execute(outer)
        assert await saved_values(database) == []

    run_scenario(scenario)


@pytest.mark.integration
def test_caught_nested_failure_still_forbids_commit() -> None:
    async def scenario(database: Database, uow: SqlAlchemyUnitOfWork) -> None:
        async def nested() -> None:
            await insert(uow, "nested")
            raise ExpectedOperationError

        async def outer() -> None:
            await insert(uow, "outer")
            with suppress(ExpectedOperationError):
                await uow.execute(nested)

        with pytest.raises(NestedOperationFailedError):
            await uow.execute(outer)
        assert await saved_values(database) == []

    run_scenario(scenario)


@pytest.mark.integration
def test_parallel_operations_have_independent_sessions_and_outcomes() -> None:
    async def scenario(database: Database, uow: SqlAlchemyUnitOfWork) -> None:
        both_started = asyncio.Event()
        starts = 0
        session_ids: set[int] = set()

        async def operation(value: str, *, fail: bool) -> None:
            nonlocal starts
            session_ids.add(id(uow.session))
            await insert(uow, value)
            starts += 1
            if starts == PARALLEL_OPERATION_COUNT:
                both_started.set()
            await both_started.wait()
            if fail:
                raise ExpectedOperationError

        results = await asyncio.gather(
            uow.execute(lambda: operation("committed", fail=False)),
            uow.execute(lambda: operation("rolled-back", fail=True)),
            return_exceptions=True,
        )

        assert len(session_ids) == PARALLEL_OPERATION_COUNT
        assert results[0] is None
        assert isinstance(results[1], ExpectedOperationError)
        assert await saved_values(database) == ["committed"]

    run_scenario(scenario)


@pytest.mark.integration
def test_cancellation_rolls_back_and_releases_connection() -> None:
    async def scenario(database: Database, uow: SqlAlchemyUnitOfWork) -> None:
        inserted = asyncio.Event()
        hold = asyncio.Event()

        async def cancelled_operation() -> None:
            await insert(uow, "cancelled")
            inserted.set()
            await hold.wait()

        task = asyncio.create_task(uow.execute(cancelled_operation))
        async with asyncio.timeout(2):
            await inserted.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            async with asyncio.timeout(2):
                await task

        async with asyncio.timeout(2):
            await uow.execute(lambda: insert(uow, "after-cancel"))
        assert await saved_values(database) == ["after-cancel"]

    run_scenario(scenario, pool_size=1)


@pytest.mark.integration
def test_completed_context_and_cross_task_reuse_are_rejected() -> None:
    async def scenario(database: Database, uow: SqlAlchemyUnitOfWork) -> None:
        release_child = asyncio.Event()
        child_ready = asyncio.Event()
        completed_context_task: asyncio.Task[None] | None = None

        async def completed_context_operation() -> None:
            nonlocal completed_context_task

            async def use_after_completion() -> None:
                child_ready.set()
                await release_child.wait()
                await uow.execute(lambda: insert(uow, "too-late"))

            completed_context_task = asyncio.create_task(use_after_completion())
            await child_ready.wait()
            await insert(uow, "committed")

        await uow.execute(completed_context_operation)
        release_child.set()
        assert completed_context_task is not None
        with pytest.raises(InactiveUnitOfWorkError):
            await completed_context_task

        child_attempted = asyncio.Event()

        async def active_outer() -> None:
            async def cross_task() -> None:
                child_attempted.set()
                await uow.execute(lambda: insert(uow, "shared"))

            child = asyncio.create_task(cross_task())
            await child_attempted.wait()
            with pytest.raises(ConcurrentUnitOfWorkError):
                await child

        await uow.execute(active_outer)
        assert await saved_values(database) == ["committed"]

    run_scenario(scenario)


@pytest.mark.integration
def test_ready_uses_real_database_and_live_stays_independent() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        live_response = await client.get("/api/health/live")
        ready_response = await client.get("/api/health/ready")

        assert live_response.status_code == status.HTTP_200_OK
        assert ready_response.status_code == status.HTTP_200_OK
        assert ready_response.json() == {
            "status": "ok",
            "checks": {"database": "ok"},
        }

    run_http_scenario(scenario)
