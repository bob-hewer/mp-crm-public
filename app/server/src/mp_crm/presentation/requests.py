"""Immutable presentation operations; fields and validation remain metadata-driven."""

from dataclasses import dataclass, field
from uuid import UUID

from mp_crm.core.access.models import TaskWorkspaceQuery
from mp_crm.presentation.kanban_order import Placement
from mp_crm.presentation.payload_reuse import KnownRecords


@dataclass(frozen=True, slots=True)
class CalendarQuery:
    start: str
    end_exclusive: str
    timezone: str = "UTC"
    filters: object | None = None
    search: str | None = None
    known_records: KnownRecords | None = None
    mapping: object | None = None
    fields: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class CalendarChange:
    record_id: UUID
    expected_version: int
    model_revision: str
    start: str
    end_exclusive: str
    all_day: bool | None = None
    time_zone: str = "UTC"
    mapping: object | None = None


@dataclass(frozen=True, slots=True)
class KanbanBoardQuery:
    filters: object | None = None
    search: str | None = None
    sort_field: str | None = None
    sort_direction: str = "asc"
    known_records: KnownRecords | None = None
    task_workspace: TaskWorkspaceQuery | None = None


@dataclass(frozen=True, slots=True)
class KanbanPageQuery:
    option: str | None
    limit: int = 50
    offset: int = 0
    filters: object | None = None
    search: str | None = None
    sort_field: str | None = None
    sort_direction: str = "asc"
    known_records: KnownRecords | None = None
    task_workspace: TaskWorkspaceQuery | None = None


@dataclass(frozen=True, slots=True)
class KanbanMove:
    record_id: UUID
    expected_version: int
    model_revision: str
    expected_board_revision: int
    option: str
    placement: Placement
    idempotency_key: str
    transition_inputs: dict[str, object] = field(default_factory=dict[str, object])
