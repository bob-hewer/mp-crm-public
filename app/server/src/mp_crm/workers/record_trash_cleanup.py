"""Discover bounded expired rows; the existing durable worker owns their cleanup."""

from uuid import uuid4

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.models import JobRequest, RunResult
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.records.lifecycle import (
    TRASH_EDGE_BATCH,
    retention_key,
    retention_operation,
)
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.workers.record_trash_purge import TRASH_PURGE_HANDLER

TRASH_PURGE_BATCH = 25


class RecordTrashCleanupWorker:
    def __init__(
        self,
        uow: IUnitOfWork,
        registry: Registry,
        repository: RecordRepository,
        jobs: DurableJobs,
    ) -> None:
        self._uow, self._registry = uow, registry
        self._repository, self._jobs = repository, jobs

    async def once(self) -> RunResult:
        async def discover() -> RunResult:
            candidates = await self._repository.expired_trash(
                tuple(await self._registry.all(self._repository.session)),
                limit=TRASH_PURGE_BATCH,
            )
            created = False
            for item in candidates:
                context = ExecutionContext(
                    SYSTEM_USER_ID,
                    SYSTEM_USER_ID,
                    retention_operation(
                        item.object_id, item.record_id, item.deleted_at
                    ),
                    origin="maintenance",
                )
                result = await self._jobs.enqueue(
                    JobRequest(
                        TRASH_PURGE_HANDLER,
                        {
                            "objectKey": item.object_key,
                            "recordId": str(item.record_id),
                            "deletedAt": item.deleted_at.isoformat(),
                            "batchLimit": TRASH_EDGE_BATCH,
                            "processed": 0,
                        },
                        context,
                        idempotency_key=retention_key(item.record_id, item.deleted_at),
                        namespace="event",
                        max_attempts=10,
                    )
                )
                created = created or result.created
            return RunResult(None, "queued" if created else "idle")

        # The discovery lane never runs user-supplied code or performs deletion.
        with execution_context(
            ExecutionContext(
                SYSTEM_USER_ID, SYSTEM_USER_ID, uuid4(), origin="maintenance"
            )
        ):
            return await self._uow.execute(discover)
