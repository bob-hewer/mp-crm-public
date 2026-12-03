"""Shared terminal barrier for internal and external durable job attempts."""

import logging
from dataclasses import replace
from traceback import walk_tb

from pydantic import ValidationError

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.execution.context import execution_context
from mp_crm.core.execution.errors import (
    ExecutionValidationError,
    LostLeaseError,
    RetryableJobError,
)
from mp_crm.core.execution.models import JobClaim, RunResult
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.validation_errors import WorkflowStepError, settings_errors
from mp_crm.records.errors import RecordError, VersionConflictError
from mp_crm.workers.ports import WorkerPorts

_LOGGER = logging.getLogger(__name__)


def _log_unexpected_failure(claim: JobClaim, error: Exception) -> None:
    while isinstance(error, WorkflowStepError):
        error = error.original
    # Exception text, notes, locals and even source lines can contain SQL/HTTP
    # secrets. Keep only code locations and the exception class for operators.
    stack = "\n".join(
        f'  File "{frame.f_code.co_filename}", line {line}, in {frame.f_code.co_name}'
        for frame, line in walk_tb(error.__traceback__)
    )
    _LOGGER.error(
        "Unexpected job failure: jobId=%s handler=%s@%s attempt=%s "
        "correlationId=%s exceptionType=%s.%s\n%s",
        claim.job.id,
        claim.job.handler.name,
        claim.job.handler.version,
        claim.epoch,
        claim.job.context.correlation_id,
        type(error).__module__,
        type(error).__qualname__,
        stack or "  No traceback available",
    )


def failure_outcome(error: Exception) -> tuple[str, bool]:
    if isinstance(error, WorkflowStepError):
        return failure_outcome(error.original)
    policies: tuple[
        tuple[type[Exception] | tuple[type[Exception], ...], str, bool], ...
    ] = (
        (RetryableJobError, "retryable_error", True),
        ((AccessDeniedError, IdentityAccessDeniedError), "access_denied", False),
        (VersionConflictError, "version_conflict", False),
        ((ExecutionValidationError, ValidationError), "invalid_payload", False),
        ((RecordError, WorkflowConfigurationError), "validation_failed", False),
        (TimeoutError, "timeout", False),
    )
    for kind, code, retryable in policies:
        if isinstance(error, kind):
            return code, retryable
    return "handler_failed", False


def failure_message(error: Exception) -> str:
    if isinstance(
        error, (RecordError, ExecutionValidationError, WorkflowConfigurationError)
    ):
        return str(error)[:4000]
    if isinstance(error, ValidationError):
        return ("Invalid step settings: " + "; ".join(settings_errors(error)))[:4000]
    code, _ = failure_outcome(error)
    return {
        "access_denied": "The execution account does not have the required access",
        "version_conflict": "The record changed; reload it before retrying",
        "timeout": "The step exceeded its execution time limit",
        "retryable_error": (
            "A required service is temporarily unavailable; the task will retry"
        ),
    }.get(
        code,
        (
            "The step could not be completed because of an internal error. "
            "Contact an administrator."
        ),
    )


async def fail_claim(
    ports: WorkerPorts, claim: JobClaim, error: Exception
) -> RunResult:
    code, retryable = failure_outcome(error)
    if code == "handler_failed":
        _log_unexpected_failure(claim, error)

    async def failure() -> str:
        status = await ports.repository.fail(
            claim, retryable=retryable, code=code, message=failure_message(error)
        )
        ports.recorder.action(
            "job.retry" if status == "queued" else "job.failed",
            "Job",
            claim.job.id,
            {"attempt": claim.epoch, "failureCode": code},
        )
        if status == "failed":
            continuation = ports.handlers.recover_failure(claim.job, code)
            if continuation is not None:
                await ports.repository.enqueue(continuation)
        return status

    try:
        with execution_context(
            replace(claim.job.context, origin="worker", causation_id=claim.job.id)
        ):
            status = await ports.application.execute(failure)
    except LostLeaseError:
        return RunResult(claim.job.id, "lease_lost")
    return RunResult(claim.job.id, status)
