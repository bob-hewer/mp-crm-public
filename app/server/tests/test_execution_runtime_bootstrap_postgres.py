"""The real HTTP and worker compositions fail closed after presence loss."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock

import httpx
import pytest
from sqlalchemy import func, select

from mp_crm.bootstrap import create_app
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.publisher_cli import create_publisher_app
from mp_crm.bootstrap.worker_cli import run_worker
from mp_crm.core.execution.errors import RuntimeNotReadyError
from mp_crm.core.execution.models import RunResult
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission
from mp_crm.orm.execution.tables import runtime_state
from mp_crm.workers.workflow_http import WorkflowHttpWorker
from tests.test_auth_postgres import ORIGIN
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    from dishka import AsyncContainer

    from mp_crm.core.config import Settings
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_publisher_owner_loss_invokes_shutdown_callback() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        lost = asyncio.Event()
        app = create_publisher_app(harness.settings, on_runtime_lost=lost.set)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN, trust_env=False
            ) as client,
        ):
            runtime = await app.state.dishka_container.get(RuntimeAdmission)
            assert (await client.get("/api/health/ready")).status_code == HTTPStatus.OK
            async with harness.database.engine.connect() as connection:
                assert (
                    await connection.scalar(select(runtime_state.c.worker_generation))
                    is None
                )
            async with harness.database.engine.begin() as connection:
                assert await connection.scalar(
                    select(func.pg_terminate_backend(runtime.ticket.owner_pid))
                )
            await asyncio.wait_for(lost.wait(), timeout=3)
            assert (
                await client.get("/api/health/ready")
            ).status_code == HTTPStatus.SERVICE_UNAVAILABLE
            assert not runtime.ready
        assert app.state.dishka_container_closed is True

    run_identity_scenario(scenario)


def test_api_readiness_and_commands_refuse_dead_runtime_owner() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        await harness.install_runtime()
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            runtime = await app.state.dishka_container.get(RuntimeAdmission)
            assert (await client.get("/api/health/ready")).status_code == HTTPStatus.OK
            async with harness.database.engine.begin() as connection:
                assert await connection.scalar(
                    select(func.pg_terminate_backend(runtime.ticket.owner_pid))
                )
            ready = await client.get("/api/health/ready")
            assert ready.status_code == HTTPStatus.SERVICE_UNAVAILABLE, ready.text
            login = await client.post(
                "/api/auth/login",
                json={"email": "admin@example.com", "password": password_value()},
            )
            assert login.status_code == HTTPStatus.SERVICE_UNAVAILABLE, login.text
            assert login.json()["error"]["code"] == "SERVICE_UNAVAILABLE"
            assert (await client.get("/api/health/live")).status_code == HTTPStatus.OK
            assert not runtime.ready
        assert app.state.dishka_container_closed is True

    run_identity_scenario(scenario)


def test_worker_presence_loss_cancels_inflight_io_and_all_lanes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        container = create_container(harness.settings)

        def existing_container(_: Settings) -> AsyncContainer:
            return container

        monkeypatch.setattr(
            "mp_crm.bootstrap.worker_cli.create_container", existing_container
        )
        external = await container.get(WorkflowHttpWorker)
        started, cancelled = asyncio.Event(), asyncio.Event()

        async def blocked_external() -> RunResult:
            started.set()
            try:
                await asyncio.Event().wait()
            finally:
                cancelled.set()
            return RunResult(None, "idle")

        monkeypatch.setattr(external, "once", AsyncMock(side_effect=blocked_external))
        before = asyncio.all_tasks()
        task = asyncio.create_task(
            run_worker(harness.settings, once=False, poll_seconds=1)
        )
        try:
            await asyncio.wait_for(started.wait(), timeout=5)
            runtime = await container.get(RuntimeAdmission)
            async with harness.database.engine.begin() as connection:
                assert (
                    await connection.scalar(select(runtime_state.c.worker_generation))
                    == 1
                )
                assert await connection.scalar(
                    select(func.pg_terminate_backend(runtime.ticket.owner_pid))
                )
            with pytest.raises(RuntimeNotReadyError):
                await asyncio.wait_for(task, timeout=4)
            assert cancelled.is_set()
            assert not runtime.ready
            assert asyncio.all_tasks() == before
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    run_identity_scenario(scenario)
