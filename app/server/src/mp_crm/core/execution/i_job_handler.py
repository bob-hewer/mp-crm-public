"""Only trusted, statically registered handlers execute; payloads are data, not code."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Protocol, runtime_checkable

if TYPE_CHECKING:
    from mp_crm.core.execution.context import ExecutionContext
    from mp_crm.core.execution.models import (
        HandlerKey,
        JobBatchResult,
        JobRecord,
        JobRequest,
    )


class IJobHandler(Protocol):
    @property
    def key(self) -> HandlerKey: ...
    def validate(self, payload: dict[str, object]) -> dict[str, object]: ...
    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> JobBatchResult | None: ...


@runtime_checkable
class IJobBudgetRecovery(Protocol):
    """Optional pure reduction after the entire failed attempt has rolled back."""

    def reduce_budget(self, payload: dict[str, object]) -> dict[str, object] | None: ...


@dataclass(frozen=True)
class JobRecordScope:
    roots: frozenset[str] | None
    read: bool = False


@runtime_checkable
class IJobScopePlanner(Protocol):
    """Read a scope hint before the business UoW; execution still validates its pin."""

    async def record_scope(self, payload: dict[str, object]) -> JobRecordScope: ...


@runtime_checkable
class IJobFailureRecovery(Protocol):
    """Optional durable continuation after a periodic task's terminal attempt."""

    def recover_failure(self, claim: JobRecord, code: str) -> JobRequest | None: ...
