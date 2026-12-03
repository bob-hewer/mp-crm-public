"""Transactional enqueue for trusted adapters, never authority inferred from payload."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.core.execution.context import execution_context

if TYPE_CHECKING:
    from mp_crm.core.contracts import IUnitOfWork
    from mp_crm.core.execution.handler_registry import HandlerRegistry
    from mp_crm.core.execution.i_change_recorder import IChangeRecorder
    from mp_crm.core.execution.i_job_repository import IJobRepository
    from mp_crm.core.execution.models import EnqueueResult, JobRequest


class DurableJobs:
    def __init__(
        self,
        uow: IUnitOfWork,
        repository: IJobRepository,
        handlers: HandlerRegistry,
        recorder: IChangeRecorder,
    ) -> None:
        self._uow = uow
        self._repository = repository
        self._handlers = handlers
        self._recorder = recorder

    async def enqueue(self, request: JobRequest) -> EnqueueResult:
        request.validate()
        self._handlers.get(request.handler).validate(request.payload)

        async def operation() -> EnqueueResult:
            with execution_context(request.context):
                result = await self._repository.enqueue(request)
                if result.created:
                    self._recorder.action(
                        "job.enqueue",
                        "Job",
                        result.job.id,
                        {
                            "handler": request.handler.name,
                            "handlerVersion": request.handler.version,
                        },
                    )
                return result

        return await self._uow.execute(operation)
