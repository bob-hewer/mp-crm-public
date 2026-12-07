"One committed claim, one fenced internal transaction, bounded retries after rollback."

import asyncio
from contextlib import suppress
from dataclasses import replace
from datetime import timedelta
from uuid import UUID, uuid4

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.execution.context import execution_context
from mp_crm.core.execution.errors import (
    ExecutionValidationError,
    JournalLimitError,
    LostLeaseError,
)
from mp_crm.core.execution.i_job_handler import (
    IJobBudgetRecovery,
    IJobScopePlanner,
    JobRecordScope,
)
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.execution.models import (
    MAX_JOB_SECONDS,
    JobBatchResult,
    JobClaim,
    RunResult,
)
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.records.operation_scope import record_operation
from mp_crm.workers.failures import fail_claim
from mp_crm.workers.ports import WorkerPorts

MIN_POLL_SECONDS = 0.1
MAX_POLL_SECONDS = 60


LEASE = timedelta(seconds=45)


class WorkerHost:
    def __init__(self, ports: WorkerPorts) -> None:
        self._ports = ports
        self._transactions = ports.transactions
        self._application = ports.application
        self._repository = ports.repository
        self._handlers = ports.handlers
        self._accounts = ports.accounts
        self._recorder = ports.recorder

    async def once(self, worker_id: UUID | None = None) -> RunResult:
        worker = worker_id if worker_id is not None else uuid4()
        claim = await self._transactions.execute(
            lambda: self._repository.claim(
                self._handlers.keys(),
                worker,
                LEASE,
                recover=self._handlers.recover_failure,
            )
        )
        if claim is None:
            return RunResult(None, "idle")
        return await self.execute_claim(claim)

    async def execute_claim(self, claim: JobClaim) -> RunResult:
        if (
            type(claim.job.timeout_seconds) is not int
            or not 1 <= claim.job.timeout_seconds <= MAX_JOB_SECONDS
        ):
            raise ExecutionValidationError
        try:
            async with asyncio.timeout(claim.job.timeout_seconds):
                payload = json_object(claim.job.payload_json)
                root = payload.get("objectKey")
                roots = (
                    frozenset({root})
                    if (
                        claim.job.handler.name
                        in {
                            "records.update",
                            "calculations.rebuild",
                            "records.fill-generated-field",
                        }
                        and isinstance(root, str)
                    )
                    else None
                )
                scope = JobRecordScope(roots)
                handler = self._handlers.get(claim.job.handler)
                if isinstance(handler, IJobScopePlanner):
                    scope = await self._transactions.execute(
                        lambda: handler.record_scope(payload), read=True
                    )
                with record_operation(scope.roots):
                    status = await self._transactions.execute(
                        lambda: self._application.execute(
                            lambda: self._execute_transaction(claim), read=scope.read
                        ),
                        read=scope.read,
                    )
        except asyncio.CancelledError:
            # Cancellation rolls back. The already committed claim is recovered by its
            # lease.
            raise
        except LostLeaseError:
            return RunResult(claim.job.id, "lease_lost")
        except Exception as error:  # noqa: BLE001 - terminal job barrier.
            if isinstance(error, JournalLimitError):
                recovered = await self._recover_budget(claim, error)
                if recovered is not None:
                    return recovered
            return await fail_claim(self._ports, claim, error)
        return RunResult(claim.job.id, status)

    async def _recover_budget(
        self, claim: JobClaim, error: JournalLimitError
    ) -> RunResult | None:
        handler = self._handlers.get(claim.job.handler)
        if not isinstance(handler, IJobBudgetRecovery):
            return None

        async def recover() -> bool:
            # The failed business transaction has ended. Reuse the existing
            # lease, cancellation and deadline fence before reducing the batch.
            current = await self._repository.lock_claim(claim)
            payload = handler.reduce_budget(json_object(current.payload_json))
            if payload is None:
                return False
            validated = self._handlers.get(current.handler).validate(payload)
            await self._repository.checkpoint(
                claim,
                JobBatchResult(validated, current.processed, current.total, done=False),
                budget_reason=str(error),
            )
            self._recorder.action(
                "job.batch_reduced", "Job", current.id, {"attempt": claim.epoch}
            )
            return True

        try:
            with execution_context(
                replace(claim.job.context, origin="worker", causation_id=claim.job.id)
            ):
                recovered = await self._application.execute(recover)
        except LostLeaseError:
            return RunResult(claim.job.id, "lease_lost")
        return RunResult(claim.job.id, "queued") if recovered else None

    async def _execute_transaction(self, claim: JobClaim) -> str:
        # The outer application boundary acquired the ordered operation fences.
        job = await self._repository.lock_claim(claim)
        context = replace(job.context, origin="worker", causation_id=job.id)
        context.validate(job=True)
        effective_user_id = context.effective_user_id
        if effective_user_id is None:
            raise ExecutionValidationError
        handler = self._handlers.get(job.handler)
        batch: JobBatchResult | None = None

        async def operation() -> None:
            nonlocal batch
            await self._accounts.lock_administration()
            actor = await self._accounts.get(effective_user_id)
            if (
                actor is None
                or actor.deleted_at is not None
                or blocked_at(actor) is not None
            ):
                raise AccessDeniedError
            # There is no stored administrator flag. Handler-specific ACL is evaluated
            # now.
            batch = await handler.execute(
                context, handler.validate(json_object(job.payload_json))
            )
            self._recorder.action(
                "job.checkpoint"
                if batch is not None and not batch.done
                else "job.succeeded",
                "Job",
                job.id,
                {"attempt": claim.epoch},
            )

        with execution_context(context):
            await self._application.execute(operation)
            # The outer application scope flushes audit/events after this returns.
            # This deadline/epoch check still rolls all handler effects back.
            if batch is None:
                await self._repository.complete(claim)
            else:
                await self._repository.checkpoint(claim, batch)
        return "queued" if batch is not None and not batch.done else "succeeded"

    async def run(self, stop: asyncio.Event, *, poll_seconds: float = 1.0) -> None:
        if not MIN_POLL_SECONDS <= poll_seconds <= MAX_POLL_SECONDS:
            raise ExecutionValidationError
        worker_id = uuid4()
        while not stop.is_set():
            result = await self.once(worker_id)
            if result.status == "idle":
                with suppress(TimeoutError):
                    await asyncio.wait_for(stop.wait(), timeout=poll_seconds)
