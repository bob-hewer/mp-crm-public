"""Independent bounded lanes; one-shot CLI retains its one-job contract."""

import asyncio
from collections.abc import Awaitable, Callable
from contextlib import suppress

from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.models import RunResult
from mp_crm.workers.blob_cleanup import BlobCleanupWorker
from mp_crm.workers.command_replay_cleanup import CommandReplayCleanupWorker
from mp_crm.workers.contact_migration_tasks import ContactMigrationTasks
from mp_crm.workers.crm_task_root_backfill import CrmTaskRootBackfill
from mp_crm.workers.history_cleanup import ExecutionHistoryCleanupWorker
from mp_crm.workers.host import MAX_POLL_SECONDS, MIN_POLL_SECONDS, WorkerHost
from mp_crm.workers.integration_webhook import IntegrationWebhookWorker
from mp_crm.workers.push import PushWorker
from mp_crm.workers.record_trash_cleanup import RecordTrashCleanupWorker
from mp_crm.workers.workflow_http import WorkflowHttpWorker

MAINTENANCE_POLL_SECONDS = 60.0
MAX_IDLE_POLL_SECONDS = 4.0
EXTERNAL_CONCURRENCY = 4


class WorkerRuntime:
    def __init__(  # noqa: PLR0913 - independently composed execution/maintenance lanes
        self,
        internal: WorkerHost,
        external: WorkflowHttpWorker,
        cleanup: BlobCleanupWorker | None = None,
        *,
        push: PushWorker | None = None,
        integrations: IntegrationWebhookWorker | None = None,
        replays: CommandReplayCleanupWorker | None = None,
        trash: RecordTrashCleanupWorker | None = None,
        history: ExecutionHistoryCleanupWorker | None = None,
        root_backfill: CrmTaskRootBackfill | None = None,
        contact_migration: ContactMigrationTasks | None = None,
    ) -> None:
        self._push = push
        self._internal = internal
        self._external = external
        self._next_lane = 0
        self._integrations = integrations
        self._maintenance = tuple(
            worker.once
            for worker in (
                contact_migration,
                root_backfill,
                cleanup,
                replays,
                trash,
                history,
            )
            if worker is not None
        )

    async def once(self) -> RunResult:
        for once in self._maintenance:
            await once()
        lanes = [self._external.once, self._internal.once]
        if self._integrations is not None:
            lanes.append(self._integrations.once)
        if self._push is not None:
            lanes.append(self._push.once)
        for offset in range(len(lanes)):
            index = (self._next_lane + offset) % len(lanes)
            result = await lanes[index]()
            if result.status != "idle":
                self._next_lane = (index + 1) % len(lanes)
                return result
        return RunResult(None, "idle")

    async def run(
        self,
        stop: asyncio.Event,
        *,
        poll_seconds: float = 1.0,
        workflow_ready: asyncio.Event | None = None,
    ) -> None:
        if not MIN_POLL_SECONDS <= poll_seconds <= MAX_POLL_SECONDS:
            raise ExecutionValidationError
        # Each task enters its own outer UoW through the existing worker owner.
        # Durable claims admit one active job per recipient; fixed pollers bound
        # total I/O without sharing an AsyncSession between concurrent tasks.
        async with asyncio.TaskGroup() as group:
            lanes = [
                group.create_task(
                    self._poll(self._internal.once, stop, poll_seconds, workflow_ready)
                ),
                *[
                    group.create_task(
                        self._poll(self._external.once, stop, poll_seconds)
                    )
                    for _ in range(EXTERNAL_CONCURRENCY)
                ],
            ]
            if self._push is not None:
                lanes.append(
                    group.create_task(self._poll(self._push.once, stop, poll_seconds))
                )
            if self._integrations is not None:
                lanes.extend(
                    group.create_task(
                        self._poll(self._integrations.once, stop, poll_seconds)
                    )
                    for _ in range(EXTERNAL_CONCURRENCY)
                )
            lanes.extend(
                group.create_task(self._poll(once, stop, MAINTENANCE_POLL_SECONDS))
                for once in self._maintenance
            )
            await stop.wait()
            # Cancel I/O and roll back in-flight transactions. Committed claims
            # recover via leases; external redelivery keeps its idempotency key.
            for lane in lanes:
                lane.cancel()

    @staticmethod
    async def _poll(
        once: Callable[[], Awaitable[RunResult | None]],
        stop: asyncio.Event,
        poll_seconds: float,
        wake: asyncio.Event | None = None,
    ) -> None:
        delay = poll_seconds
        ceiling = max(poll_seconds, min(MAX_IDLE_POLL_SECONDS, poll_seconds * 4))
        while not stop.is_set():
            if wake is not None:
                wake.clear()
            result = await once()
            if result is None or result.status == "idle":
                with suppress(TimeoutError):
                    await asyncio.wait_for((wake or stop).wait(), timeout=delay)
                delay = min(ceiling, delay * 2)
            else:
                delay = poll_seconds
