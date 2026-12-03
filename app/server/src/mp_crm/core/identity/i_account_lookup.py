"""Fenced account-state reads without a dependency on account commands."""

from typing import Protocol
from uuid import UUID

from mp_crm.records.models import RecordResult


class IAccountLookup(Protocol):
    async def lock_administration(self) -> None: ...

    async def get(self, user_id: UUID) -> RecordResult | None: ...
