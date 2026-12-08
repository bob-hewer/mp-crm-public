"""Connect generic relations and row-scoped security to the existing UoW."""

from dishka import Provider, Scope

from mp_crm.api.relation_services import RelationHttpServices
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.booking_completion import BookingCompletion
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.relation_ports import RelationPorts
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.reservation_records import ReservationRecords
from mp_crm.core.access.resource_calendar import ResourceCalendar
from mp_crm.core.access.resource_reservations import Reservations, ReservationServices
from mp_crm.core.access.task_dependency_settings import TaskDependencySettings
from mp_crm.core.access.task_resources import TaskResources
from mp_crm.core.access.user_contact import UserContact
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.task_deadline_jobs import TaskDeadlineJobs
from mp_crm.orm.crm_task_roots import CrmTaskRootRepository
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.pipelines.runtime import PipelineRuntime
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.field_editing import RecordEditGate
from mp_crm.records.field_validation import FieldValidation
from mp_crm.relations.writer import RelationWriter


def _writer(  # noqa: PLR0913 - composed relation mutation collaborators
    uow: IUnitOfWork,
    repository: RelationRepository,
    calculations: ICalculationRuntime,
    editing: RecordEditGate,
    pipelines: PipelineRuntime,
    roots: CrmTaskRootRepository,
    validation: FieldValidation,
) -> RelationWriter:
    return RelationWriter(
        uow,
        repository,
        calculations,
        editing=editing,
        pipelines=pipelines,
        roots=roots,
        validation=validation,
    )


def _reservation_services(
    calendar: ResourceCalendar,
    records: ReservationRecords,
    jobs: TaskDeadlineJobs,
    preferences: IPreferenceRepository,
) -> ReservationServices:
    return ReservationServices(calendar, records, jobs, preferences)


def _reservations(
    services: ReservationServices, commands: AuthorizedRecordCommands
) -> Reservations:
    return services.commands(commands)


def create_relation_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(UserContact)
    provider.provide(ResourceStore)
    provider.provide(ResourceCalendar)
    provider.provide(TaskResources)
    provider.provide(BookingCompletion)
    provider.provide(ReservationRecords)
    provider.provide(_reservation_services)
    provider.provide(_reservations, provides=Reservations)
    provider.provide(TaskDependencySettings)
    provider.provide(RelationRepository)
    provider.provide(_writer, provides=RelationWriter)
    provider.provide(RecordScope)
    provider.provide(RelationPorts)
    provider.provide(AuthorizedRelations)
    provider.provide(AuthorizedMetadata)
    provider.provide(RelationHttpServices)
    return provider
