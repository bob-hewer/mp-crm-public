"Current-administrator boundary for durable-job creation, inspection and cancellation."

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.core.execution.context import (
    actor_context,
    current_context,
)
from mp_crm.core.execution.models import HandlerKey, JobRequest

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    from mp_crm.core.access.administration import AdministrativeAuthorization
    from mp_crm.core.access.models import PermissionAction
    from mp_crm.core.contracts import IUnitOfWork
    from mp_crm.core.execution.durable_jobs import DurableJobs
    from mp_crm.core.execution.handler_registry import HandlerRegistry
    from mp_crm.core.execution.i_change_recorder import IChangeRecorder
    from mp_crm.core.execution.i_job_repository import IJobRepository
    from mp_crm.core.execution.models import EnqueueResult, JobRecord


class JobAdministration:
    def __init__(  # noqa: PLR0913 - operator authorization, transaction and installed signatures
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        repository: IJobRepository,
        jobs: DurableJobs,
        recorder: IChangeRecorder,
        handlers: HandlerRegistry,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._repository = repository
        self._jobs = jobs
        self._recorder = recorder
        self._handlers = handlers

    async def diagnostics(self, actor_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorize(actor_id, "read")
            result = await self._repository.diagnostics(self._handlers.supported_keys())
            return result.public()

        return await self._uow.execute(operation, read=True)

    async def _authorize(self, actor_id: UUID, action: PermissionAction) -> None:
        await self._authorization.require(actor_id, "jobs", action)

    async def enqueue_update(
        self,
        actor_id: UUID,
        payload: dict[str, object],
        *,
        idempotency_key: str | None = None,
        run_at: datetime | None = None,
    ) -> EnqueueResult:
        async def operation() -> EnqueueResult:
            await self._authorize(actor_id, "create")
            with actor_context(actor_id):
                request = JobRequest(
                    HandlerKey("records.update", 1),
                    payload,
                    current_context(),
                    idempotency_key=idempotency_key,
                    run_at=run_at,
                )
                return await self._jobs.enqueue(request)

        return await self._uow.execute(operation)

    async def get(self, actor_id: UUID, job_id: UUID) -> JobRecord:
        async def operation() -> JobRecord:
            await self._authorize(actor_id, "read")
            return await self._repository.get(job_id)

        return await self._uow.execute(operation, read=True)

    async def list(
        self, actor_id: UUID, *, limit: int = 50, offset: int = 0
    ) -> tuple[dict[str, object], ...]:
        async def operation() -> tuple[dict[str, object], ...]:
            await self._authorize(actor_id, "read")
            return await self._repository.list(limit, offset)

        return await self._uow.execute(operation, read=True)

    async def attempts(
        self, actor_id: UUID, job_id: UUID
    ) -> tuple[dict[str, object], ...]:
        async def operation() -> tuple[dict[str, object], ...]:
            await self._authorize(actor_id, "read")
            return await self._repository.attempts(job_id)

        return await self._uow.execute(operation, read=True)

    async def cancel(
        self, actor_id: UUID, job_id: UUID, expected_version: int
    ) -> JobRecord:
        async def operation() -> JobRecord:
            await self._authorize(actor_id, "update")
            with actor_context(actor_id):
                previous = await self._repository.get(job_id)
                result = await self._handlers.cancel(previous, expected_version)
                if result is None:
                    result = await self._repository.cancel(job_id, expected_version)
                if result.version != previous.version:
                    self._recorder.action(
                        "job.cancel", "Job", job_id, {"jobVersion": result.version}
                    )
                return result

        return await self._uow.execute(operation)

    async def retry(
        self, actor_id: UUID, job_id: UUID, expected_version: int
    ) -> JobRecord:
        async def operation() -> JobRecord:
            await self._authorize(actor_id, "update")
            with actor_context(actor_id):
                result = await self._repository.retry(job_id, expected_version)
                self._recorder.action(
                    "job.retry", "Job", job_id, {"jobVersion": result.version}
                )
                return result

        return await self._uow.execute(operation)
