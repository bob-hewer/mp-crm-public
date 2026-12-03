"""Private session persistence runs only inside an existing application UoW."""

from datetime import datetime
from typing import Protocol
from uuid import UUID

from mp_crm.core.auth.models import SessionAuthenticationState, StoredSession


class ISessionRepository(Protocol):
    async def create(self, session: StoredSession, token_hash: bytes) -> None: ...

    async def get_by_token(
        self, token_hash: bytes, *, lock: bool = True
    ) -> StoredSession | None:
        """Read under the caller's IAM fence; mutations also lock the session row."""
        ...

    async def get_authentication_state_by_token(
        self, token_hash: bytes, *, lock: bool = True
    ) -> SessionAuthenticationState | None:
        """Read current session/account scalars under the caller's IAM fence."""
        ...

    async def touch(self, session: StoredSession) -> None: ...

    async def replace_token(self, session_id: UUID, token_hash: bytes) -> None: ...

    async def revoke(self, session_id: UUID, now: datetime) -> None: ...

    async def add_csrf(self, session_id: UUID, digest: bytes, now: datetime) -> None:
        """Retain a bounded set of tokens, including the one just inserted."""
        ...

    async def has_csrf(self, session_id: UUID, digest: bytes) -> bool: ...

    async def clear_csrf(self, session_id: UUID) -> None: ...
