"""Authorized field rebuild action, sharing durable execution and suppression."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.core.execution.context import (
    actor_context,
    current_context,
    execution_context,
)
from mp_crm.core.execution.models import HandlerKey, JobRequest

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.calculations.rebuild import ICalculationRebuild
    from mp_crm.core.access.administration import AdministrativeAuthorization
    from mp_crm.core.contracts import IUnitOfWork
    from mp_crm.core.execution.durable_jobs import DurableJobs
    from mp_crm.core.execution.models import EnqueueResult


class CalculationRebuildActions:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        jobs: DurableJobs,
        calculations: ICalculationRebuild,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._jobs = jobs
        self._calculations = calculations

    async def enqueue_calculation(
        self,
        actor_id: UUID,
        object_key: str,
        field_key: str,
        *,
        run_automations: bool,
        idempotency_key: str,
    ) -> EnqueueResult:
        async def operation() -> EnqueueResult:
            await self._authorization.require(actor_id, "settings", "update")
            with actor_context(actor_id):
                context = replace(
                    current_context(), suppress_automation=not run_automations
                )
                with execution_context(context):
                    payload = await self._calculations.prepare(object_key, field_key)
                    result = await self._jobs.enqueue(
                        JobRequest(
                            HandlerKey("calculations.rebuild", 1),
                            payload,
                            context,
                            idempotency_key=idempotency_key,
                        )
                    )
                    if result.created:
                        await self._calculations.track(
                            object_key, field_key, result.job.id
                        )
                    return result

        return await self._uow.execute(operation)
