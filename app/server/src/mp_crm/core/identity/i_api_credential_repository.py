"""Private API credential storage in the caller's identity transaction."""

from datetime import datetime
from typing import Protocol
from uuid import UUID

from mp_crm.core.identity.virtual_identity_models import ApiCredential


class IApiCredentialRepository(Protocol):
    async def get(self, user_id: UUID) -> ApiCredential | None: ...

    async def get_many(
        self, user_ids: tuple[UUID, ...]
    ) -> dict[UUID, ApiCredential]: ...

    async def find(self, digest: bytes) -> ApiCredential | None: ...

    async def replace(self, credential: ApiCredential) -> None: ...

    async def revoke(self, user_id: UUID, now: datetime) -> None: ...
