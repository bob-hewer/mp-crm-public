"""Wire security services to the existing single UoW and generic record kernel."""

from dishka import Provider, Scope

from mp_crm.api.access_services import AccessHttpServices
from mp_crm.api.record_services import RecordHttpServices
from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.bootstrap.record_command_ports import AccessRecordCommands
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.booking_schedule import BookingSchedules
from mp_crm.core.access.calculation_visibility import CalculationVisibility
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.live_records import AuthorizedLiveRecords
from mp_crm.core.access.notification_center import NotificationCenter
from mp_crm.core.access.record_changes import AuthorizedRecordChanges
from mp_crm.core.access.record_command_ports import RecordCommandPorts
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_export import RecordExport
from mp_crm.core.access.record_import import RecordImport
from mp_crm.core.access.record_preview import AuthorizedRecordPreview
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_values import AuthorizedRelationValues
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.access.self_profile import SelfProfile
from mp_crm.core.access.system_roles import SystemRoles
from mp_crm.core.access.task_assignment_views import TaskAssignmentViews
from mp_crm.core.access.task_distribution import TaskDistribution
from mp_crm.core.access.task_list_moves import TaskListMoves
from mp_crm.core.access.task_list_ordering import TaskListOrdering
from mp_crm.core.access.task_reminder_settings import TaskReminderSettings
from mp_crm.core.access.task_repeat_settings import TaskRepeatSettings
from mp_crm.core.access.task_schedules import TaskSchedules
from mp_crm.core.cache import SharedCache
from mp_crm.core.config import Settings
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.options.runtime import OptionRuntime
from mp_crm.orm.access.repository import AccessRepository
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.field_editing import RecordEditGate
from mp_crm.records.field_validation import FieldValidation
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.write_access import RecordWriteAccess
from mp_crm.records.writer import RecordWriter


def _access_commands(  # noqa: PLR0913 - compose protected common writer dependencies
    uow: IUnitOfWork,
    registry: Registry,
    records: RecordRepository,
    resources: ResourceStore,
    calculations: ICalculationRuntime,
    editing: RecordEditGate,
    options: OptionRuntime,
    validation: FieldValidation,
) -> AccessRecordCommands:
    writer = RecordWriter(
        uow,
        registry,
        records,
        RecordWriteAccess(system_commands=frozenset({"Group", "Role"})),
        resources=resources,
        calculations=calculations,
        editing=editing,
        options=options,
        validation=validation,
    )
    return AccessRecordCommands(writer)


def _catalogue(
    uow: IUnitOfWork,
    authorization: AdministrativeAuthorization,
    reader: RecordReader,
    commands: AccessRecordCommands,
    repository: IAccessRepository,
) -> AccessCatalogue:
    return AccessCatalogue(uow, authorization, reader, commands.writer, repository)


def _access_repository(
    uow: SqlAlchemyUnitOfWork,
    registry: Registry,
    settings: Settings,
    cache: SharedCache,
) -> IAccessRepository:
    repository = AccessRepository(uow, registry)
    if settings.cache_policy_inputs_enabled:
        repository.configure_policy_inputs_cache(
            cache,
            ttl_seconds=settings.cache_policy_inputs_ttl_seconds,
            timeout_seconds=settings.cache_timeout_seconds,
        )
    return repository


def create_access_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(_access_repository, provides=IAccessRepository)
    provider.provide(_access_commands, provides=AccessRecordCommands)
    provider.provide(_catalogue, provides=AccessCatalogue)
    provider.provide(_system_roles, provides=SystemRoles)
    provider.provide(AccessBindings)
    provider.provide(RolePolicies)
    provider.provide(AdministrativeAuthorization)
    provider.provide(RecordAuthorization)
    provider.provide(CalculationVisibility)
    provider.provide(SelfProfile)
    provider.provide(RecordExport)
    provider.provide(RecordImport)
    provider.provide(AuthorizedRecordQueries)
    provider.provide(AuthorizedRelationValues)
    provider.provide(AuthorizedRecordPreview)
    provider.provide(AuthorizedRecordChanges)
    provider.provide(AuthorizedLiveRecords)
    provider.provide(RecordCommandPorts)
    provider.provide(AuthorizedRecordCommands)
    provider.provide(BookingSchedules)
    provider.provide(TaskSchedules)
    provider.provide(TaskListMoves)
    provider.provide(TaskDistribution)
    provider.provide(TaskListOrdering)
    provider.provide(TaskAssignmentViews)
    provider.provide(TaskRepeatSettings)
    provider.provide(TaskReminderSettings)
    provider.provide(NotificationCenter)
    provider.provide(SessionHttpBoundary)
    provider.provide(AccessHttpServices)
    provider.provide(RecordHttpServices)
    return provider


def _system_roles(  # noqa: PLR0913 - explicit system role and installation wording ports
    uow: IUnitOfWork,
    accounts: IAccountRepository,
    reader: RecordReader,
    commands: AccessRecordCommands,
    repository: IAccessRepository,
    configuration: IConfigurationRepository,
    preferences: IPreferenceRepository,
) -> SystemRoles:
    return SystemRoles(
        uow, accounts, reader, commands.writer, repository, configuration, preferences
    )
