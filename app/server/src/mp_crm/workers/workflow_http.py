"""The existing durable queue is the HTTP outbox; network I/O has no active UoW."""

import asyncio
from dataclasses import replace
from uuid import uuid4

from pydantic import JsonValue, ValidationError

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.execution.context import execution_context
from mp_crm.core.execution.errors import ExecutionValidationError, LostLeaseError
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.execution.models import JobClaim, RunResult
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.core.workflows.authority import require_run_authority
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.execution_models import WorkflowRun
from mp_crm.core.workflows.http_models import (
    HTTP_WORKFLOW_HANDLER,
    IWorkflowHttpTransport,
    build_http_step,
)
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.machine import EffectResult, advance, arguments, current_node
from mp_crm.core.workflows.output_codec import encode_output
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.validation_errors import WorkflowStepError, settings_errors
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.records.errors import RecordError
from mp_crm.workers.failures import fail_claim
from mp_crm.workers.host import LEASE
from mp_crm.workers.ports import WorkerPorts
from mp_crm.workers.workflow import StepPayload


class WorkflowHttpWorker:
    def __init__(
        self,
        ports: WorkerPorts,
        runs: IWorkflowExecutionRepository,
        scheduler: WorkflowStepScheduler,
        transport: IWorkflowHttpTransport,
    ) -> None:
        self._ports = ports
        self._runs = runs
        self._scheduler = scheduler
        self._transport = transport

    async def _load(self, claim: JobClaim) -> WorkflowRun:
        await lock_calculations(self._ports.transactions.session)
        job = await self._ports.repository.lock_claim(claim)
        await self._ports.accounts.lock_administration()
        actor_id = job.context.effective_user_id
        if actor_id is None:
            raise AccessDeniedError
        actor = await self._ports.accounts.get(actor_id)
        if (
            actor is None
            or actor.deleted_at is not None
            or blocked_at(actor) is not None
        ):
            raise AccessDeniedError
        payload = StepPayload.model_validate(json_object(job.payload_json))
        run = await self._runs.get(payload.run_id, lock=True)
        if (
            run.revision != payload.revision
            or run.job_id != job.id
            or run.actor_id != actor_id
            or run.checkpoint.status != "running"
            or current_node(run.checkpoint).kind != "http"
        ):
            raise ExecutionValidationError
        await require_run_authority(self._runs, run)
        return run

    async def once(self) -> RunResult:
        claim = await self._ports.transactions.execute(
            lambda: self._ports.repository.claim(
                (HTTP_WORKFLOW_HANDLER,), uuid4(), LEASE, fair=True
            )
        )
        if claim is None:
            return RunResult(None, "idle")
        context = replace(
            claim.job.context,
            origin="workflow",
            causation_id=claim.job.id,
            suppress_automation=True,
        )
        run: WorkflowRun | None = None
        with execution_context(context):
            try:
                async with asyncio.timeout(claim.job.timeout_seconds):
                    run = await self._ports.transactions.execute(
                        lambda: self._load(claim)
                    )
                    step = build_http_step(arguments(run.checkpoint))
                    # This call is outside BOTH UoWs. A lost acknowledgement can cause
                    # redelivery, so the remote idempotency key uses logical transition.
                    output = await self._transport.send(
                        step, f"workflow-http:{run.id}:{run.checkpoint.transitions}"
                    )
                    await self._ports.transactions.execute(
                        lambda: self._complete(claim, output)
                    )
            except LostLeaseError:
                return RunResult(claim.job.id, "lease_lost")
            except Exception as error:  # noqa: BLE001 - persist a sanitized terminal outcome after rollback.
                if run is not None and isinstance(
                    error,
                    (
                        RecordError,
                        ValidationError,
                        ExecutionValidationError,
                        WorkflowConfigurationError,
                    ),
                ):
                    message = (
                        "; ".join(settings_errors(error))
                        if isinstance(error, ValidationError)
                        else str(error)
                    )
                    error = WorkflowStepError(
                        current_node(run.checkpoint), error, message
                    )
                return await fail_claim(self._ports, claim, error)
        return RunResult(claim.job.id, "succeeded")

    async def _complete(self, claim: JobClaim, output: dict[str, JsonValue]) -> None:
        encode_output(output)
        run = await self._load(claim)

        async def operation() -> None:
            checkpoint = advance(run.checkpoint, EffectResult(output=output))
            updated = await self._runs.checkpoint(run, checkpoint, output)
            self._ports.recorder.action(
                "workflow.step_completed",
                "WorkflowRun",
                run.id,
                {
                    "nodeId": current_node(run.checkpoint).id,
                    "transition": checkpoint.transitions,
                },
            )
            if checkpoint.status == "running":
                await self._scheduler.enqueue(updated, claim.job.context)
            self._ports.recorder.action(
                "job.succeeded", "Job", claim.job.id, {"attempt": claim.epoch}
            )

        await self._ports.application.execute(operation)
        await self._ports.repository.complete(claim)
