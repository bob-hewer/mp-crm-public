"""Private credential persistence, joined to the common User record identity."""

from typing import Protocol
from uuid import UUID


class ICredentialRepository(Protocol):
    async def lock_administration(self) -> None: ...

    async def get_hash(self, user_id: UUID) -> str | None: ...

    async def insert(self, user_id: UUID, password_hash: str) -> None: ...

    async def replace(self, user_id: UUID, password_hash: str) -> None: ...
