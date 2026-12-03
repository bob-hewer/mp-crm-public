"""One explicitly selected field, pinned definition and resumable record cursor."""

from typing import Protocol
from uuid import UUID

from mp_crm.core.execution.models import JobBatchResult


class ICalculationRebuild(Protocol):
    async def prepare(self, object_key: str, field_key: str) -> dict[str, object]: ...
    async def batch(self, payload: dict[str, object]) -> JobBatchResult: ...
    async def track(self, object_key: str, field_key: str, job_id: UUID) -> None: ...
