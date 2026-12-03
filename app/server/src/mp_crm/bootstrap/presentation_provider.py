"""Presentation composition root; all adapters share the existing UoW."""

from dishka import Provider, Scope

from mp_crm.api.presentation_services import (
    CalendarHttpServices,
    KanbanHttpServices,
    UIHttpServices,
)
from mp_crm.orm.presentation.analytics_repository import AnalyticsRepository
from mp_crm.orm.presentation.filter_presets import FilterPresetRepository
from mp_crm.orm.presentation.layout_repository import LayoutRepository
from mp_crm.orm.presentation.order_repository import OrderRepository
from mp_crm.orm.presentation.pipeline_metric_repository import PipelineMetricRepository
from mp_crm.orm.presentation.preference_repository import PreferenceRepository
from mp_crm.orm.presentation.view_queries import ViewQueries
from mp_crm.presentation.access import PresentationAccess
from mp_crm.presentation.analytics_queries import AnalyticsQueries
from mp_crm.presentation.calendar_commands import CalendarCommands
from mp_crm.presentation.calendar_queries import CalendarQueries
from mp_crm.presentation.filter_presets import FilterPresets
from mp_crm.presentation.i_layout_repository import ILayoutRepository
from mp_crm.presentation.i_order_repository import IOrderRepository
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.presentation.i_view_queries import IViewQueries
from mp_crm.presentation.kanban_commands import KanbanCommands, KanbanMutationPorts
from mp_crm.presentation.kanban_queries import KanbanQueries, KanbanQueryPorts
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.navigation import Navigation, NavigationPorts
from mp_crm.presentation.pipeline_metric_queries import PipelineMetricQueries
from mp_crm.presentation.preference_service import PreferencePorts, UserPreferences
from mp_crm.presentation.record_coloring import RecordColoring
from mp_crm.presentation.record_projection import PresentationRecords
from mp_crm.presentation.shell import ShellBootstrap
from mp_crm.presentation.table_queries import TableQueries
from mp_crm.presentation.task_metrics import TaskMetrics


def create_presentation_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(LayoutRepository, provides=ILayoutRepository)
    provider.provide(OrderRepository, provides=IOrderRepository)
    provider.provide(PreferenceRepository, provides=IPreferenceRepository)
    provider.provide(ViewQueries, provides=IViewQueries)
    for service in (
        FilterPresetRepository,
        FilterPresets,
        PresentationAccess,
        AnalyticsRepository,
        AnalyticsQueries,
        TaskMetrics,
        PipelineMetricRepository,
        PipelineMetricQueries,
        PresentationRecords,
        RecordColoring,
        LayoutQueries,
        KanbanMutationPorts,
        KanbanCommands,
        KanbanQueryPorts,
        KanbanQueries,
        CalendarQueries,
        CalendarCommands,
        TableQueries,
        PreferencePorts,
        UserPreferences,
        NavigationPorts,
        Navigation,
        ShellBootstrap,
        CalendarHttpServices,
        KanbanHttpServices,
        UIHttpServices,
    ):
        provider.provide(service)
    return provider
