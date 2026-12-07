"""Typed record command intents independent of HTTP and persistence."""

from dataclasses import dataclass
from uuid import UUID

from mp_crm.records.task_reminders import ReminderRules


@dataclass(frozen=True, slots=True)
class RecordCreate:
    model_revision: str
    values: dict[str, object]
    idempotency_key: str | None = None
    time_zone: str = "UTC"
    title_locale: str = "en"
    crm_object: str | None = None
    task_reminders: ReminderRules = ()
    record_id: UUID | None = None


@dataclass(frozen=True, slots=True)
class RecordPatch:
    expected_version: int
    model_revision: str
    values: dict[str, object]
    time_zone: str = "UTC"
    title_locale: str = "en"
    milestones: frozenset[UUID] = frozenset()
    release_future_reservations: bool = False


@dataclass(frozen=True, slots=True)
class RecordVersionChange:
    expected_version: int
    model_revision: str


@dataclass(frozen=True, slots=True)
class RecordBatchPatch:
    records: tuple[tuple[UUID, int], ...]
    model_revision: str
    values: dict[str, object]
    time_zone: str = "UTC"
    title_locale: str = "en"
