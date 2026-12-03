"""Worker recovery remains observable while API/publisher presence stays alive."""

from __future__ import annotations

import asyncio
import os
from datetime import datetime
from typing import TYPE_CHECKING
from uuid import uuid4

import psycopg
import pytest
from sqlalchemy import event, func, select, text
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.prepared_cache import prepared_caches
from mp_crm.core.config import Settings
from mp_crm.core.execution.errors import RuntimeNotReadyError
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission
from mp_crm.orm.execution.tables import runtime_state
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.publication_runtime import WorkflowPublicationRuntime
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import Connection, ExecutionContext

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


async def worker_clock(harness: IdentityHarness) -> tuple[int | None, datetime | None]:
    async with harness.database.engine.connect() as connection:
        generation, ready = (
            await connection.execute(
                select(
                    runtime_state.c.worker_generation, runtime_state.c.worker_ready_at
                )
            )
        ).one()
    assert generation is None or isinstance(generation, int)
    assert ready is None or isinstance(ready, datetime)
    return generation, ready


@pytest.mark.parametrize("cached", [False, True])
def test_worker_clock_follows_actual_cache_preparation(
    *, cached: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    if cached and _REDIS_URL is None:
        pytest.skip("Set MP_CRM_TEST_REDIS_URL to disposable Redis")

    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        settings = Settings.model_validate(
            harness.settings.model_dump()
            | {
                "cache_redis_url": _REDIS_URL if cached else "",
                "cache_namespace": "worker-admission-" + uuid4().hex,
                "cache_timeout_seconds": 1,
            }
        )
        api = RuntimeAdmission(harness.database.engine, capacity=5)
        api_ticket = await api.start()
        container = create_container(settings)
        preparing, release, admitted, leave = [asyncio.Event() for _ in range(4)]
        prepared_at: datetime | None = None
        original_start = WorkflowPublicationRuntime.start

        async def delayed_start(owner: WorkflowPublicationRuntime) -> None:
            nonlocal prepared_at
            preparing.set()
            await release.wait()
            await original_start(owner)
            async with harness.database.engine.connect() as connection:
                value = await connection.scalar(select(func.clock_timestamp()))
            assert isinstance(value, datetime)
            prepared_at = value

        if cached:
            monkeypatch.setattr(WorkflowPublicationRuntime, "start", delayed_start)

        async def run() -> None:
            async with prepared_caches(container, role="worker"):
                admitted.set()
                await leave.wait()

        task = asyncio.create_task(run())
        try:
            if cached:
                await asyncio.wait_for(preparing.wait(), timeout=5)
                assert await worker_clock(harness) == (None, None)
                assert not (await container.get(RuntimeAdmission)).ready
                release.set()
            await asyncio.wait_for(admitted.wait(), timeout=5)
            generation, ready = await worker_clock(harness)
            assert generation == 1
            assert ready is not None
            if cached:
                assert prepared_at is not None
                assert ready > prepared_at
            assert (
                await container.get(RuntimeAdmission)
            ).ticket.generation == api_ticket.generation
        finally:
            release.set()
            leave.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            await container.close()
            await api.close()

    run_identity_scenario(scenario, timeout=60)


def test_concurrent_workers_share_clock_and_only_full_worker_outage_advances_it() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        api, first, second, later = [
            RuntimeAdmission(harness.database.engine, capacity=5) for _ in range(4)
        ]
        try:
            api_ticket = await api.start()
            assert await worker_clock(harness) == (None, None)
            left, right = await asyncio.gather(
                first.start(worker=True), second.start(worker=True)
            )
            generation, ready = await worker_clock(harness)
            assert generation == 1
            assert isinstance(ready, datetime)
            assert ready > api_ticket.ready_at
            assert left.generation == right.generation == api_ticket.generation
            await first.close()
            joined = await later.start(worker=True)
            assert joined.ready_at == api_ticket.ready_at
            assert await worker_clock(harness) == (generation, ready)
            await second.close()
            await later.close()
            async with harness.database.engine.begin() as connection:
                await api.validate(connection)
            replacement = RuntimeAdmission(harness.database.engine, capacity=5)
            try:
                recovered = await replacement.start(worker=True)
                next_generation, next_ready = await worker_clock(harness)
                assert next_generation == generation + 1
                assert isinstance(next_ready, datetime)
                assert next_ready > ready
                assert recovered.generation == api_ticket.generation
                assert recovered.ready_at == api_ticket.ready_at
            finally:
                await replacement.close()
        finally:
            await asyncio.gather(
                api.close(), first.close(), second.close(), later.close()
            )

    run_identity_scenario(scenario)


def test_worker_owner_killed_before_clock_commit_leaves_no_worker_epoch() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        api = RuntimeAdmission(harness.database.engine, capacity=5)
        worker = RuntimeAdmission(harness.database.engine, capacity=5)
        api_ticket = await api.start()
        killed: list[int] = []
        url = harness.settings.database_url.get_secret_value().replace(
            "postgresql+psycopg://", "postgresql://", 1
        )

        def kill_after_update(
            connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _executemany: bool,  # noqa: FBT001 - SQLAlchemy event signature
        ) -> None:
            if not statement.startswith(
                "UPDATE mp_execution_runtime SET worker_generation"
            ):
                return
            pid = connection.exec_driver_sql("SELECT pg_backend_pid()").scalar_one()
            assert isinstance(pid, int)
            with psycopg.connect(url, autocommit=True) as killer:
                assert killer.execute(
                    "SELECT pg_terminate_backend(%s)", (pid,)
                ).fetchone() == (True,)
            killed.append(pid)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "after_cursor_execute", kill_after_update)
        try:
            with pytest.raises(SQLAlchemyError):
                await worker.start(worker=True)
            assert len(killed) == 1
            assert not worker.ready
        finally:
            event.remove(engine, "after_cursor_execute", kill_after_update)
            await worker.close()
        replacement = RuntimeAdmission(harness.database.engine, capacity=5)
        try:
            assert await worker_clock(harness) == (None, None)
            async with harness.database.engine.begin() as connection:
                await api.validate(connection)
                assert (
                    await connection.scalar(
                        text("SELECT count(*) FROM pg_locks WHERE pid=:pid"),
                        {"pid": killed[0]},
                    )
                    == 0
                )
            joined = await replacement.start(worker=True)
            assert joined.generation == api_ticket.generation
            assert (await worker_clock(harness))[0] == 1
        finally:
            await replacement.close()
            await api.close()

    run_identity_scenario(scenario)


def test_worker_recovery_waits_for_old_admitted_transaction_with_live_api() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        api, previous, replacement = [
            RuntimeAdmission(harness.database.engine, capacity=5) for _ in range(3)
        ]
        admitted, release = asyncio.Event(), asyncio.Event()
        recovering: asyncio.Task[object] | None = None

        async def operation() -> None:
            admitted.set()
            await release.wait()

        api_ticket = await api.start()
        old = await previous.start(worker=True)
        before = await worker_clock(harness)
        uow = SqlAlchemyUnitOfWork(
            harness.database.session_factory, before_operation=previous.validate
        )
        working = asyncio.create_task(uow.execute(operation))
        try:
            await admitted.wait()
            async with harness.database.engine.begin() as connection:
                assert await connection.scalar(
                    select(func.pg_terminate_backend(old.owner_pid))
                )
            recovering = asyncio.create_task(replacement.start(worker=True))
            with pytest.raises(TimeoutError):
                await asyncio.wait_for(asyncio.shield(recovering), timeout=0.1)
            assert await worker_clock(harness) == before
            release.set()
            await working
            await recovering
            current_generation, current_ready = await worker_clock(harness)
            assert before[0] is not None
            assert before[1] is not None
            assert current_generation == before[0] + 1
            assert current_ready is not None
            assert current_ready > before[1]
            assert replacement.ticket.generation == api_ticket.generation
            with pytest.raises(RuntimeNotReadyError):
                await uow.execute(operation)
        finally:
            release.set()
            if recovering is not None:
                recovering.cancel()
            await asyncio.gather(
                working,
                *((recovering,) if recovering is not None else ()),
                return_exceptions=True,
            )
            await asyncio.gather(api.close(), previous.close(), replacement.close())

    run_identity_scenario(scenario)


@pytest.mark.parametrize("survivor", [False, True])
def test_actual_worker_connection_loss_respects_surviving_presence(
    *, survivor: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        api, first, second, replacement = [
            RuntimeAdmission(harness.database.engine, capacity=5) for _ in range(4)
        ]
        try:
            api_ticket = await api.start()
            dead = await first.start(worker=True)
            if survivor:
                await second.start(worker=True)
            generation, ready = await worker_clock(harness)
            assert isinstance(generation, int)
            assert isinstance(ready, datetime)
            async with harness.database.engine.begin() as connection:
                assert await connection.scalar(
                    select(func.pg_terminate_backend(dead.owner_pid))
                )
            joined = await replacement.start(worker=True)
            current_generation, current_ready = await worker_clock(harness)
            assert current_generation == generation + int(not survivor)
            assert isinstance(current_ready, datetime)
            assert (current_ready == ready) if survivor else (current_ready > ready)
            assert joined.generation == api_ticket.generation
            async with harness.database.engine.begin() as connection:
                await api.validate(connection)
                with pytest.raises(RuntimeNotReadyError):
                    await first.validate(connection)
        finally:
            await asyncio.gather(
                api.close(), first.close(), second.close(), replacement.close()
            )

    run_identity_scenario(scenario)
