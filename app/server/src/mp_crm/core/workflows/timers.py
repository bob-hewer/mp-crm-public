"""Field-date occurrence identity changes when the watched value is rescheduled."""

import hashlib
from datetime import UTC, datetime, timedelta
from uuid import UUID

from mp_crm.core.workflows.errors import invalid


def field_due_at(value: datetime, offset_seconds: int = 0) -> datetime:
    """Positive offset means after; negative means before. Compare instants in UTC."""
    if value.tzinfo is None or value.utcoffset() is None:
        invalid("A field-date timer requires an explicit timezone")
    return value.astimezone(UTC) + timedelta(seconds=offset_seconds)


def occurrence_key(
    version_id: UUID,
    record_id: UUID,
    field: str,
    value: datetime,
    offset_seconds: int = 0,
) -> str:
    due = field_due_at(value, offset_seconds)
    source = f"{version_id}:{record_id}:{field}:{due.isoformat()}"
    return hashlib.sha256(source.encode()).hexdigest()
