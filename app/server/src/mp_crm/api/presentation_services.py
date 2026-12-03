"""Static transport dependency bundles, not runtime service locators."""

from dataclasses import dataclass

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.presentation.calendar_commands import CalendarCommands
from mp_crm.presentation.calendar_queries import CalendarQueries
from mp_crm.presentation.kanban_commands import KanbanCommands
from mp_crm.presentation.kanban_queries import KanbanQueries
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.navigation import Navigation
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.presentation.shell import ShellBootstrap
from mp_crm.presentation.table_queries import TableQueries


@dataclass(frozen=True, slots=True)
class KanbanHttpServices:
    boundary: SessionHttpBoundary
    queries: KanbanQueries
    commands: KanbanCommands


@dataclass(frozen=True, slots=True)
class CalendarHttpServices:
    boundary: SessionHttpBoundary
    queries: CalendarQueries
    commands: CalendarCommands


@dataclass(frozen=True, slots=True)
class UIHttpServices:
    boundary: SessionHttpBoundary
    tables: TableQueries
    layouts: LayoutQueries
    preferences: UserPreferences
    navigation: Navigation
    shell: ShellBootstrap
