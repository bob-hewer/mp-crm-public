"""Applied layout read port. Authoring writes only occur through schema apply."""

from typing import Protocol
from uuid import UUID

from mp_crm.presentation.layouts import LayoutDocument


class ILayoutRepository(Protocol):
    async def prepared(self, object_id: UUID, kind: str) -> LayoutDocument | None: ...
    async def get(self, object_id: UUID, kind: str) -> LayoutDocument | None: ...
