"""Persistent view order participates in the caller's record transaction."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition, RecordResult
    from mp_crm.records.selection import RecordSelection


class IOrderRepository(Protocol):
    async def lock(self, definition: ObjectDefinition, status: str) -> None: ...
    async def board_revision(
        self, definition: ObjectDefinition, status: str
    ) -> int: ...
    async def advance_board(
        self, definition: ObjectDefinition, status: str, expected_revision: int
    ) -> int: ...
    async def column_order(
        self,
        definition: ObjectDefinition,
        status: str,
        option: str | None,
        *,
        selection: RecordSelection | None = None,
    ) -> tuple[UUID, ...]: ...
    async def replace(
        self,
        definition: ObjectDefinition,
        status: str,
        option: str | None,
        order: tuple[UUID, ...],
    ) -> None: ...
    async def advance_record(
        self,
        definition: ObjectDefinition,
        record_id: UUID,
        expected_version: int,
        actor_id: UUID,
    ) -> RecordResult: ...
