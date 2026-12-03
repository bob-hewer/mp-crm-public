"""Session contracts reference the generic User record, not a second User schema."""

from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from mp_crm.records.models import RecordResult


@dataclass(frozen=True, slots=True)
class StoredSession:
    id: UUID
    user_id: UUID
    credential_version: int
    created_at: datetime
    last_seen_at: datetime
    idle_expires_at: datetime
    absolute_expires_at: datetime
    revoked_at: datetime | None = None
    remember_me: bool = False

    @property
    def expires_at(self) -> datetime:
        return min(self.idle_expires_at, self.absolute_expires_at)


@dataclass(frozen=True, slots=True)
class AuthenticatedSession:
    session: StoredSession
    user: RecordResult


@dataclass(frozen=True, slots=True)
class SessionAuthenticationState:
    """Current persistence scalars for authentication, never a User display DTO."""

    session: StoredSession
    user_deleted_at: datetime | None
    user_blocked_at: object
    user_credential_version: object
    blocked_at_present: bool


@dataclass(frozen=True, slots=True)
class SessionGrant:
    context: AuthenticatedSession
    token: str = field(repr=False)
    csrf_token: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class SessionDescription:
    context: AuthenticatedSession
    csrf_token: str = field(repr=False)
