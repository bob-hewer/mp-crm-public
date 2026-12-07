"""Applied and prepared layout reads through the active session."""

from typing import Protocol
from uuid import UUID

from mp_crm.presentation.layouts import LayoutDocument


class ILayoutRepository(Protocol):
    async def prepared(self, object_id: UUID, kind: str) -> LayoutDocument | None: ...
    async def get(self, object_id: UUID, kind: str) -> LayoutDocument | None: ...
    async def source(self, object_id: UUID, kind: str) -> LayoutDocument | None: ...
