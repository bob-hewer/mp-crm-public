"""Unexpected worker failures keep an operator stack without exposing inputs."""

import asyncio
import logging
from datetime import UTC, datetime
from typing import NoReturn
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.contracts import IUnitOfWork, TransactionOperation
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.errors import ExecutionValidationError, RetryableJobError
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import HandlerKey, JobClaim, JobRecord
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.workflows.definition import Node
from mp_crm.core.workflows.validation_errors import WorkflowStepError
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import ValueValidationError, VersionConflictError
from mp_crm.workers.failures import fail_claim
from mp_crm.workers.ports import WorkerPorts

_LOGGER_NAME = "mp_crm.workers.failures"
_PUBLIC_INTERNAL_ERROR = (
    "The step could not be completed because of an internal error. "
    "Contact an administrator."
)


async def _execute(operation: TransactionOperation[str]) -> str:
    return await operation()


def _failure_ports() -> tuple[WorkerPorts, Mock, JobClaim]:
    actor, now = uuid4(), datetime.now(UTC)
    job = JobRecord(
        id=uuid4(),
        handler=HandlerKey("workflow.step", 1),
        status="running",
        version=2,
        attempts=1,
        max_attempts=3,
        timeout_seconds=15,
        run_at=now,
        created_at=now,
        finished_at=None,
        failure_code=None,
        context=ExecutionContext(actor, actor, uuid4()),
        payload_json='{"secret":"PRIVATE-PAYLOAD"}',
    )
    repository = Mock(spec=IJobRepository, fail=AsyncMock(return_value="failed"))
    ports = WorkerPorts(
        transactions=Mock(spec=SqlAlchemyUnitOfWork),
        application=Mock(spec=IUnitOfWork, execute=AsyncMock(side_effect=_execute)),
        repository=repository,
        handlers=HandlerRegistry(),
        accounts=Mock(spec=IAccountRepository),
        recorder=Mock(spec=IChangeRecorder),
    )
    return ports, repository, JobClaim(job, 1, uuid4(), now)


def _unexpected_failure(private_value: str) -> IndexError:
    def failing_handler() -> NoReturn:
        message = f"Internal error with {private_value}"
        raise IndexError(message)  # PRIVATE-SOURCE-LINE must not enter the log.

    try:
        failing_handler()
    except IndexError as error:
        error.add_note("PRIVATE-EXCEPTION-NOTE")
        return error


def test_unexpected_failure_logs_identity_and_stack_without_exception_inputs(
    caplog: pytest.LogCaptureFixture,
) -> None:
    ports, repository, claim = _failure_ports()
    error = _unexpected_failure("PRIVATE-LOCAL-AND-MESSAGE")
    with caplog.at_level(logging.ERROR, logger=_LOGGER_NAME):
        result = asyncio.run(fail_claim(ports, claim, error))
    assert (result.job_id, result.status) == (claim.job.id, "failed")
    repository.fail.assert_awaited_once_with(
        claim,
        retryable=False,
        code="handler_failed",
        message=_PUBLIC_INTERNAL_ERROR,
    )
    assert len(caplog.records) == 1
    record = caplog.records[0]
    assert (record.name, record.levelno) == (_LOGGER_NAME, logging.ERROR)
    assert record.exc_info is None
    assert record.stack_info is None
    diagnostic = record.getMessage()
    assert f"jobId={claim.job.id}" in diagnostic
    assert "handler=workflow.step@1" in diagnostic
    assert "attempt=1" in diagnostic
    assert f"correlationId={claim.job.context.correlation_id}" in diagnostic
    assert "builtins.IndexError" in diagnostic
    assert "test_worker_failure_diagnostics.py" in diagnostic
    assert "in _unexpected_failure" in diagnostic
    for secret in (
        "PRIVATE-PAYLOAD",
        "PRIVATE-LOCAL-AND-MESSAGE",
        "PRIVATE-SOURCE-LINE",
        "PRIVATE-EXCEPTION-NOTE",
        str(claim.lease_token),
    ):
        assert secret not in caplog.text


def test_contextual_unexpected_failure_keeps_the_original_exception_stack(
    caplog: pytest.LogCaptureFixture,
) -> None:
    ports, _, claim = _failure_ports()
    original = _unexpected_failure("PRIVATE-INNER-ERROR")
    error = WorkflowStepError(
        Node(id="update", kind="update", label="Update"),
        original,
        "Safe step diagnostic",
    )
    with caplog.at_level(logging.ERROR, logger=_LOGGER_NAME):
        asyncio.run(fail_claim(ports, claim, error))
    assert len(caplog.records) == 1
    assert "builtins.IndexError" in caplog.text
    assert "in _unexpected_failure" in caplog.text
    assert "PRIVATE-INNER-ERROR" not in caplog.text


@pytest.mark.parametrize(
    "error",
    [
        AccessDeniedError(),
        ExecutionValidationError("Required field is missing"),
        ValueValidationError("Required field is missing"),
        VersionConflictError("Record version changed"),
        RetryableJobError(),
        TimeoutError(),
    ],
)
def test_expected_job_failures_do_not_emit_internal_error_logs(
    caplog: pytest.LogCaptureFixture, error: Exception
) -> None:
    ports, _, claim = _failure_ports()
    with caplog.at_level(logging.ERROR, logger=_LOGGER_NAME):
        asyncio.run(fail_claim(ports, claim, error))
    assert not caplog.records
