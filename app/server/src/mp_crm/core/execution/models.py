"Immutable execution contracts; public status does not contain job input or secrets."

from __future__ import annotations

import re
from dataclasses import dataclass, field
from datetime import UTC
from typing import TYPE_CHECKING

from mp_crm.core.contracts.value_shapes import is_text, is_timestamp
from mp_crm.core.execution.errors import (
    ExecutionHistoryExpiredError,
    ExecutionValidationError,
)
from mp_crm.core.execution.json_codec import canonical_json

MAX_HANDLER_VERSION = 2147483647


if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    from mp_crm.core.execution.context import ExecutionContext


MAX_ATTEMPTS = 10
MAX_JOB_SECONDS = 20
MAX_IDEMPOTENCY_LENGTH = 128
_NAME = re.compile(r"[a-z][a-z0-9_.-]{0,95}")


@dataclass(frozen=True, slots=True, order=True)
class HandlerKey:
    name: str
    version: int

    def validate(self) -> None:
        if (
            not is_text(self.name)
            or not _NAME.fullmatch(self.name)
            or type(self.version) is not int
            or not 1 <= self.version <= MAX_HANDLER_VERSION
        ):
            raise ExecutionValidationError


@dataclass(frozen=True, slots=True)
class JobRequest:
    handler: HandlerKey
    payload: dict[str, object] = field(repr=False)
    context: ExecutionContext
    idempotency_key: str | None = None
    run_at: datetime | None = None
    max_attempts: int = 3
    timeout_seconds: int = 15
    namespace: str = "request"
    recipient_key: str | None = None

    def validate(self) -> None:
        if self.recipient_key is not None and (
            not is_text(self.recipient_key)
            or re.fullmatch(r"[0-9a-f]{64}", self.recipient_key) is None
        ):
            raise ExecutionValidationError
        if not is_text(self.namespace) or self.namespace not in {"request", "event"}:
            raise ExecutionValidationError
        self.handler.validate()
        self.context.validate(job=True)
        canonical_json(self.payload)
        if self.idempotency_key is not None and (
            not is_text(self.idempotency_key)
            or not 1 <= len(self.idempotency_key) <= MAX_IDEMPOTENCY_LENGTH
            or not self.idempotency_key.isascii()
            or not self.idempotency_key.isprintable()
        ):
            raise ExecutionValidationError
        if (
            type(self.max_attempts) is not int
            or not 1 <= self.max_attempts <= MAX_ATTEMPTS
        ):
            raise ExecutionValidationError
        if (
            type(self.timeout_seconds) is not int
            or not 1 <= self.timeout_seconds <= MAX_JOB_SECONDS
        ):
            raise ExecutionValidationError
        if self.run_at is not None and (
            not is_timestamp(self.run_at)
            or self.run_at.tzinfo is None
            or self.run_at.utcoffset() is None
        ):
            raise ExecutionValidationError

    def fingerprint_source(self) -> str:
        self.validate()
        return canonical_json(
            {
                "namespace": self.namespace,
                "handler": self.handler.name,
                "handlerVersion": self.handler.version,
                "payload": self.payload,
                "context": self.context.semantic_payload(),
                "runAt": self.run_at.astimezone(UTC).isoformat()
                if self.run_at
                else None,
                "maxAttempts": self.max_attempts,
                "timeoutSeconds": self.timeout_seconds,
            }
        )


@dataclass(frozen=True, slots=True)
class JobRecord:
    id: UUID
    handler: HandlerKey
    status: str
    version: int
    attempts: int
    max_attempts: int
    timeout_seconds: int
    run_at: datetime
    created_at: datetime
    finished_at: datetime | None
    failure_code: str | None
    context: ExecutionContext
    payload_json: str = field(repr=False)
    processed: int = 0
    total: int | None = None
    history_purged_at: datetime | None = None

    def public(self) -> dict[str, object]:
        if self.history_purged_at is not None:
            raise ExecutionHistoryExpiredError
        return {
            "id": str(self.id),
            "handler": self.handler.name,
            "handlerVersion": self.handler.version,
            "status": self.status,
            "version": self.version,
            "attempts": self.attempts,
            "maxAttempts": self.max_attempts,
            "runAt": self.run_at.isoformat(),
            "createdAt": self.created_at.isoformat(),
            "finishedAt": self.finished_at.isoformat() if self.finished_at else None,
            "failureCode": self.failure_code,
            "effectiveUserId": str(self.context.effective_user_id),
            "correlationId": str(self.context.correlation_id),
            "progress": {"processed": self.processed, "total": self.total},
        }


@dataclass(frozen=True, slots=True)
class JobBatchResult:
    payload: dict[str, object]
    processed: int
    total: int | None
    done: bool


@dataclass(frozen=True, slots=True)
class JobClaim:
    job: JobRecord
    epoch: int
    lease_token: UUID = field(repr=False)
    expires_at: datetime


@dataclass(frozen=True, slots=True)
class RunResult:
    job_id: UUID | None
    status: str

    def public(self) -> dict[str, object]:
        return {
            "jobId": str(self.job_id) if self.job_id else None,
            "status": self.status,
        }


@dataclass(frozen=True, slots=True)
class EnqueueResult:
    job: JobRecord
    created: bool


@dataclass(frozen=True, slots=True)
class JobDiagnostics:
    observed_at: datetime
    queued: int
    running: int
    failed: int
    expired_claims: int
    oldest_due_at: datetime | None
    incompatible_jobs: int
    incompatible: tuple[tuple[HandlerKey, int], ...]
    incompatible_truncated: bool

    def public(self) -> dict[str, object]:
        return {
            "observedAt": self.observed_at.isoformat(),
            "queued": self.queued,
            "running": self.running,
            "failed": self.failed,
            "expiredClaims": self.expired_claims,
            "oldestDueAt": self.oldest_due_at.isoformat()
            if self.oldest_due_at
            else None,
            "oldestDueAgeSeconds": max(
                0.0, (self.observed_at - self.oldest_due_at).total_seconds()
            )
            if self.oldest_due_at
            else None,
            "incompatibleJobs": self.incompatible_jobs,
            "incompatible": [
                {"handler": key.name, "handlerVersion": key.version, "jobs": count}
                for key, count in self.incompatible
            ],
            "incompatibleTruncated": self.incompatible_truncated,
        }
