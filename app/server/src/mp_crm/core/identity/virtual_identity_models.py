"""Virtual identities remain User records; API credentials have their own lifecycle."""

from dataclasses import dataclass, field
from datetime import datetime
from uuid import UUID

from mp_crm.records.models import RecordResult

SYSTEM_USER_ID = UUID("00000000-0000-4000-8000-000000000001")


@dataclass(frozen=True, slots=True)
class ApiCredential:
    user_id: UUID
    digest: bytes = field(repr=False)
    prefix: str
    created_at: datetime
    revoked_at: datetime | None = None


@dataclass(frozen=True, slots=True)
class IntegrationIdentity:
    user: RecordResult
    key: ApiCredential | None
    role_ids: tuple[UUID, ...]
    group_ids: tuple[UUID, ...]


@dataclass(frozen=True, slots=True)
class IntegrationGrant:
    identity: IntegrationIdentity
    token: str = field(repr=False)
