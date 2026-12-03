"""A blocked external/cleanup lane cannot starve internal work or shutdown."""

import asyncio
from functools import partial
from unittest.mock import AsyncMock, Mock

import pytest

from mp_crm.core.execution.models import RunResult
from mp_crm.workers.blob_cleanup import BlobCleanupWorker
from mp_crm.workers.command_replay_cleanup import CommandReplayCleanupWorker
from mp_crm.workers.host import MIN_POLL_SECONDS, WorkerHost
from mp_crm.workers.integration_webhook import IntegrationWebhookWorker
from mp_crm.workers.runtime import (
    EXTERNAL_CONCURRENCY,
    MAX_IDLE_POLL_SECONDS,
    WorkerRuntime,
)
from mp_crm.workers.workflow_http import WorkflowHttpWorker


async def blocked_lane(started: asyncio.Event, finished: set[str], name: str) -> None:
    started.set()
    try:
        await asyncio.Event().wait()
    finally:
        finished.add(name)


@pytest.mark.parametrize("cancel", [False, True])
def test_lanes_progress_independently_and_leave_no_pending_tasks(
    *, cancel: bool
) -> None:
    async def scenario() -> None:
        external_started, cleanup_started, replay_started, internal_ran = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )
        finished: set[str] = set()
        stop = asyncio.Event()

        async def external_once() -> RunResult:
            await blocked_lane(external_started, finished, "external")
            return RunResult(None, "idle")

        async def internal_once() -> RunResult:
            await external_started.wait()
            await cleanup_started.wait()
            await replay_started.wait()
            internal_ran.set()
            return RunResult(None, "idle")

        internal = Mock(spec=WorkerHost, once=AsyncMock(side_effect=internal_once))
        external = Mock(
            spec=WorkflowHttpWorker, once=AsyncMock(side_effect=external_once)
        )
        cleanup = Mock(
            spec=BlobCleanupWorker,
            once=AsyncMock(
                side_effect=partial(blocked_lane, cleanup_started, finished, "cleanup")
            ),
        )
        replays = Mock(
            spec=CommandReplayCleanupWorker,
            once=AsyncMock(
                side_effect=partial(blocked_lane, replay_started, finished, "replay")
            ),
        )
        before = asyncio.all_tasks()
        runtime = WorkerRuntime(internal, external, cleanup, replays=replays)
        task = asyncio.create_task(runtime.run(stop, poll_seconds=0.1))
        try:
            await asyncio.wait_for(internal_ran.wait(), 1)
            assert not finished
            if cancel:
                task.cancel()
                with pytest.raises(asyncio.CancelledError):
                    await task
            else:
                stop.set()
                await asyncio.wait_for(task, 1)
            assert finished == {"external", "cleanup", "replay"}
            assert asyncio.all_tasks() == before
            assert external.once.await_count == EXTERNAL_CONCURRENCY
            cleanup.once.assert_awaited_once()
            replays.once.assert_awaited_once()
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(scenario())


def test_one_shot_rotates_busy_lanes_without_starving_workflows() -> None:
    async def scenario() -> None:
        calls: list[str] = []

        async def busy(name: str) -> RunResult:
            calls.append(name)
            return RunResult(None, "succeeded")

        internal = Mock(
            spec=WorkerHost, once=AsyncMock(side_effect=partial(busy, "internal"))
        )
        external = Mock(
            spec=WorkflowHttpWorker,
            once=AsyncMock(side_effect=partial(busy, "external")),
        )
        integrations = Mock(
            spec=IntegrationWebhookWorker,
            once=AsyncMock(side_effect=partial(busy, "integration")),
        )
        runtime = WorkerRuntime(internal, external, integrations=integrations)
        for _ in range(6):
            await runtime.once()
        assert calls == ["external", "internal", "integration"] * 2

    asyncio.run(scenario())


def test_maintenance_drains_then_sleeps_without_delaying_internal_lane() -> None:
    async def scenario() -> None:
        stop = asyncio.Event()
        drained, progressed = asyncio.Event(), asyncio.Event()
        cleanup_calls = 0
        internal_calls = 0

        async def cleanup_once() -> RunResult:
            nonlocal cleanup_calls
            cleanup_calls += 1
            if cleanup_calls <= 5:  # noqa: PLR2004 - five nonempty maintenance batches
                return RunResult(None, "succeeded")
            drained.set()
            return RunResult(None, "idle")

        async def internal_once() -> RunResult:
            nonlocal internal_calls
            await drained.wait()
            internal_calls += 1
            if internal_calls == 3:  # noqa: PLR2004 - progress while maintenance sleeps
                progressed.set()
            return RunResult(None, "idle")

        internal = Mock(spec=WorkerHost, once=AsyncMock(side_effect=internal_once))
        external = Mock(
            spec=WorkflowHttpWorker,
            once=AsyncMock(return_value=RunResult(None, "idle")),
        )
        cleanup = Mock(spec=BlobCleanupWorker, once=AsyncMock(side_effect=cleanup_once))
        runtime = WorkerRuntime(internal, external, cleanup)
        task = asyncio.create_task(runtime.run(stop, poll_seconds=MIN_POLL_SECONDS))
        try:
            await asyncio.wait_for(progressed.wait(), timeout=1)
            assert cleanup_calls == 6  # noqa: PLR2004 - five batches plus empty probe
        finally:
            stop.set()
            await asyncio.wait_for(task, timeout=1)

    asyncio.run(scenario())


def test_idle_backoff_keeps_due_budget_and_resets_after_work() -> None:
    async def scenario() -> None:
        stop = asyncio.Event()
        parked, received, drained = asyncio.Event(), asyncio.Event(), asyncio.Event()
        calls = 0
        pending = False
        processed = 0

        async def once() -> RunResult:
            nonlocal calls, pending, processed
            calls += 1
            if pending:
                pending = False
                processed += 1
                received.set()
                return RunResult(None, "succeeded")
            if calls == 3:  # noqa: PLR2004 - reach the maximum idle delay
                parked.set()
            if processed:
                drained.set()
            return RunResult(None, "idle")

        internal = Mock(spec=WorkerHost, once=AsyncMock(side_effect=once))
        external = Mock(
            spec=WorkflowHttpWorker,
            once=AsyncMock(return_value=RunResult(None, "idle")),
        )
        task = asyncio.create_task(WorkerRuntime(internal, external).run(stop))
        try:
            await asyncio.wait_for(parked.wait(), timeout=5)
            pending = True
            # New work arrives after a fully idle queue. The unchanged normal
            # due-job budget leaves one second beyond the four-second backoff.
            await asyncio.wait_for(received.wait(), timeout=MAX_IDLE_POLL_SECONDS + 1)
            await asyncio.wait_for(drained.wait(), timeout=1)
            received.clear()
            pending = True
            await asyncio.wait_for(received.wait(), timeout=2)
            assert processed == 2  # noqa: PLR2004 - busy work reset the idle delay
        finally:
            stop.set()
            await asyncio.wait_for(task, timeout=1)

    asyncio.run(scenario())
