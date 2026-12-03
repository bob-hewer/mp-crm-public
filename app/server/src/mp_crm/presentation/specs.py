"""Immutable view settings, not per-business-object classes."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from mp_crm.presentation.coloring import ColoringSpec


@dataclass(frozen=True, slots=True)
class KanbanSpec:
    status_field: str
    create_in: tuple[str, ...] = ()
    aggregate_field: str | None = None
    color_columns: bool = False
    coloring: ColoringSpec | None = None
    aggregate_operation: str = "sum"
    column_options: tuple[str, ...] | None = None


@dataclass(frozen=True, slots=True)
class CalendarSpec:
    start_field: str
    end_field: str | None = None
    duration_field: str | None = None
    all_day_field: str | None = None
    color_field: str | None = None
    default_view: str = "week"
    coloring: ColoringSpec | None = None
    start_hour: int = 8
    end_hour: int = 24
    point: bool = False
    card_fields: tuple[str, ...] = ()

    @property
    def temporal_fields(self) -> frozenset[str]:
        return frozenset(
            key
            for key in (
                self.start_field,
                self.end_field,
                self.duration_field,
                self.all_day_field,
            )
            if key is not None
        )


@dataclass(frozen=True, slots=True)
class NavigationSpec:
    visible: bool = True
    folder: str = ""
    order: int = 100


@dataclass(frozen=True, slots=True)
class EntityUI:
    open_mode: str = "page"
    icon: str = "database"
    color: str = "#18181b"
    navigation: NavigationSpec = field(default_factory=NavigationSpec)
    kanban: KanbanSpec | None = None
    calendar: CalendarSpec | None = None
    table_coloring: ColoringSpec | None = None
    tasks_enabled: bool = False
    schedule: CalendarSpec | None = None
    global_calendar: bool | None = None
    task_deadline_field: str | None = None
    booking_enabled: bool = False
    schedule_fields: frozenset[str] = frozenset()
    record_opening: dict[str, dict[str, str]] = field(
        default_factory=lambda: dict[str, dict[str, str]]()
    )
