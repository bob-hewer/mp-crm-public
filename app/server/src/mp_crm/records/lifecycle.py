"""The ordinary record trash policy; metadata and IAM lifecycles are separate."""

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from uuid import UUID, uuid5

TRASH_RETENTION = timedelta(days=100)
TRASH_EDGE_BATCH = 100
_RETENTION_NAMESPACE = UUID("5934b176-c818-46bd-b85d-582bc39beed2")


def retention_key(record_id: UUID, deleted_at: datetime) -> str:
    micros = (
        deleted_at.astimezone(UTC) - datetime(1970, 1, 1, tzinfo=UTC)
    ) // timedelta(microseconds=1)
    return f"trash:{record_id}:{micros}"


def retention_operation(object_id: UUID, record_id: UUID, deleted_at: datetime) -> UUID:
    return uuid5(
        _RETENTION_NAMESPACE, f"{object_id}:{retention_key(record_id, deleted_at)}"
    )


@dataclass(frozen=True, slots=True)
class PurgeProgress:
    removed: int
    done: bool
    purged: bool = False


@dataclass(frozen=True, slots=True)
class ExpiredTrash:
    object_key: str
    object_id: UUID
    record_id: UUID
    deleted_at: datetime
