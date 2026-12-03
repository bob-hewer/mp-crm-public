"""Application port for reading applied schema and previewing a candidate."""

from __future__ import annotations

from typing import TYPE_CHECKING, Protocol

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition


class ISchemaRepository(Protocol):
    async def all(self) -> tuple[ObjectDefinition, ...]: ...
    async def get(self, key: str) -> ObjectDefinition: ...
    async def preview(
        self, definitions: list[ObjectDefinition]
    ) -> dict[str, object]: ...
