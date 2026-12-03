"""Dynamic subscriptions resolved before the business transaction commits."""

from dataclasses import dataclass
from typing import Protocol

from mp_crm.core.execution.changes import Change
from mp_crm.core.execution.errors import JournalLimitError
from mp_crm.core.execution.models import JobRequest

MAX_DELIVERIES = 1000


def require_delivery_capacity(current: int, additional: int, budget: int) -> None:
    if current + additional > budget:
        raise JournalLimitError


@dataclass(frozen=True)
class EventDelivery:
    subscription: str
    request: JobRequest


class IEventDeliveries(Protocol):
    async def resolve(
        self, change: Change, payload: dict[str, object]
    ) -> tuple[EventDelivery, ...]: ...

    async def resolve_many(
        self, entries: tuple[tuple[Change, dict[str, object]], ...]
    ) -> tuple[tuple[EventDelivery, ...], ...]: ...
