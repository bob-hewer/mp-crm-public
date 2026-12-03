"""Privileged history query port; no public generic-record bypass."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from uuid import UUID


class IAuditRepository(Protocol):
    async def field_changes(
        self, object_key: str, record_id: UUID, since: int, through: int
    ) -> tuple[dict[str, object], ...]: ...

    async def page(
        self,
        limit: int,
        offset: int,
        *,
        object_key: str | None = None,
        record_id: UUID | None = None,
    ) -> tuple[dict[str, object], ...]: ...
