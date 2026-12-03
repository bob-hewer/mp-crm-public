"""Persistence operations participate in the caller's transaction."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from collections.abc import Callable
    from datetime import timedelta
    from uuid import UUID

    from mp_crm.core.execution.models import (
        EnqueueResult,
        HandlerKey,
        JobBatchResult,
        JobClaim,
        JobDiagnostics,
        JobRecord,
        JobRequest,
    )


class IJobRepository(Protocol):
    async def diagnostics(
        self, supported: tuple[HandlerKey, ...]
    ) -> JobDiagnostics: ...
    async def enqueue(self, request: JobRequest) -> EnqueueResult: ...
    async def enqueue_many(
        self, requests: tuple[JobRequest, ...]
    ) -> tuple[EnqueueResult, ...]: ...
    async def claim(  # noqa: PLR0913 - lease, ownership, fairness and optional exact job
        self,
        handlers: tuple[HandlerKey, ...],
        worker_id: UUID,
        lease: timedelta,
        *,
        recover: Callable[[JobRecord, str], JobRequest | None] | None = None,
        fair: bool = False,
        job_id: UUID | None = None,
    ) -> JobClaim | None: ...
    async def lock_claim(self, claim: JobClaim) -> JobRecord: ...
    async def complete(self, claim: JobClaim) -> None: ...
    async def checkpoint(
        self,
        claim: JobClaim,
        result: JobBatchResult,
        *,
        budget_reason: str | None = None,
    ) -> None: ...
    async def fail(
        self, claim: JobClaim, *, retryable: bool, code: str, message: str | None = None
    ) -> str: ...
    async def get(self, job_id: UUID) -> JobRecord: ...
    async def list(self, limit: int, offset: int) -> tuple[dict[str, object], ...]: ...
    async def attempts(self, job_id: UUID) -> tuple[dict[str, object], ...]: ...
    async def cancel(self, job_id: UUID, expected_version: int) -> JobRecord: ...
    async def retry(self, job_id: UUID, expected_version: int) -> JobRecord: ...
