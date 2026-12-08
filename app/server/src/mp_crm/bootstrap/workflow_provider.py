from collections.abc import AsyncGenerator
from dataclasses import dataclass

from dishka import Provider, Scope

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.relation_values import AuthorizedRelationValues
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.task_board_transitions import TaskBoardTransitions
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_event_deliveries import IEventDeliveries
from mp_crm.core.identity.account_lookup import AccountLookup
from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.core.integrations.event_deliveries import (
    CombinedEventDeliveries,
    IntegrationEventDeliveries,
)
from mp_crm.core.workflows.action_invocations import (
    WorkflowActionPorts,
    WorkflowActions,
)
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.api_catalogue import WorkflowApiCatalogue
from mp_crm.core.workflows.calls import WorkflowCalls
from mp_crm.core.workflows.event_conditions import WorkflowEventConditions
from mp_crm.core.workflows.event_deliveries import WorkflowEventDeliveries
from mp_crm.core.workflows.executions import WorkflowExecutionPorts, WorkflowExecutions
from mp_crm.core.workflows.http_models import IWorkflowHttpTransport
from mp_crm.core.workflows.human import WorkflowHumanPorts, WorkflowHumanTasks
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.i_human_repository import IWorkflowHumanRepository
from mp_crm.core.workflows.i_repository import IWorkflowRepository
from mp_crm.core.workflows.publication import WorkflowPublication
from mp_crm.core.workflows.record_effects import WorkflowRecordEffects
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.core.workflows.relation_effects import WorkflowRelationEffects
from mp_crm.core.workflows.run_starter import WorkflowRunStarter
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.task_effects import WorkflowTaskEffects
from mp_crm.core.workflows.task_moves import WorkflowTaskMoves
from mp_crm.core.workflows.task_records import WorkflowTaskRecords
from mp_crm.core.workflows.task_rescheduling import WorkflowTaskSchedules
from mp_crm.core.workflows.timer_planner import WorkflowTimerPlanner
from mp_crm.core.workflows.value_validation import WorkflowValueValidation
from mp_crm.core.workflows.webhooks import WorkflowWebhookPorts, WorkflowWebhooks
from mp_crm.options.runtime import OptionRuntime
from mp_crm.orm.resource_calendar import ResourceStore
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.executions import WorkflowExecutionRepository
from mp_crm.orm.workflows.human import WorkflowHumanRepository
from mp_crm.orm.workflows.repository import WorkflowRepository
from mp_crm.records.field_validation import FieldValidation
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.repository import RecordRepository
from mp_crm.records.write_access import RecordWriteAccess
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.blob_cleanup import BlobCleanupWorker
from mp_crm.workers.command_replay_cleanup import CommandReplayCleanupWorker
from mp_crm.workers.contact_migration_tasks import ContactMigrationTasks
from mp_crm.workers.crm_task_root_backfill import CrmTaskRootBackfill
from mp_crm.workers.history_cleanup import ExecutionHistoryCleanupWorker
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.http_clients import OutboundHttpClients
from mp_crm.workers.http_transport import WorkflowHttpTransport
from mp_crm.workers.integration_webhook import IntegrationWebhookWorker
from mp_crm.workers.push import PushWorker
from mp_crm.workers.record_trash_cleanup import RecordTrashCleanupWorker
from mp_crm.workers.runtime import WorkerRuntime
from mp_crm.workers.workflow import WorkflowStepHandler, WorkflowStepPorts
from mp_crm.workers.workflow_event import WorkflowEventHandler, WorkflowEventPorts
from mp_crm.workers.workflow_http import WorkflowHttpWorker
from mp_crm.workers.workflow_timer import WorkflowTimerHandler, WorkflowTimerPorts


@dataclass(frozen=True)
class EventConditionResources:
    uow: SqlAlchemyUnitOfWork
    registry: Registry
    records: RecordRepository
    calculations: ICalculationRuntime
    credentials: ICredentialRepository
    access: IAccessRepository


def event_record_access(
    resources: EventConditionResources,
) -> tuple[RecordAuthorization, RecordReader]:
    # Journal delivery resolution already runs inside the caller-owned transaction.
    # Join its underlying coordinator without recursively constructing the journal.
    reader = RecordReader(
        resources.uow,
        resources.registry,
        resources.records,
        calculations=resources.calculations,
    )
    accounts = AccountLookup(reader, resources.credentials)
    authorization = RecordAuthorization(accounts, resources.access)
    return authorization, reader


def event_conditions(resources: EventConditionResources) -> WorkflowEventConditions:
    return WorkflowEventConditions(*event_record_access(resources))


def workflow_event_deliveries(
    repository: IWorkflowExecutionRepository,
    conditions: WorkflowEventConditions,
    resources: EventConditionResources,
) -> WorkflowEventDeliveries:
    authorization, reader = event_record_access(resources)
    outputs = WorkflowRecordOutputs(
        authorization, AuthorizedRelationValues(authorization, reader), reader
    )
    return WorkflowEventDeliveries(repository, conditions, outputs)


def worker_runtime(  # noqa: PLR0913 - explicit independent worker lane dependencies
    internal: WorkerHost,
    external: WorkflowHttpWorker,
    cleanup: BlobCleanupWorker,
    integrations: IntegrationWebhookWorker,
    replays: CommandReplayCleanupWorker,
    trash: RecordTrashCleanupWorker,
    history: ExecutionHistoryCleanupWorker,
    root_backfill: CrmTaskRootBackfill,
    contact_migration: ContactMigrationTasks,
    push: PushWorker,
) -> WorkerRuntime:
    return WorkerRuntime(
        internal,
        external,
        cleanup,
        integrations=integrations,
        replays=replays,
        trash=trash,
        history=history,
        root_backfill=root_backfill,
        contact_migration=contact_migration,
        push=push,
    )


def event_deliveries(
    workflows: WorkflowEventDeliveries, integrations: IntegrationEventDeliveries
) -> IEventDeliveries:
    return CombinedEventDeliveries(workflows, integrations)


async def outbound_http_clients() -> AsyncGenerator[OutboundHttpClients]:
    clients = OutboundHttpClients()
    try:
        yield clients
    finally:
        await clients.close()


def workflow_task_records(  # noqa: PLR0913 - trusted workflow projection
    uow: IUnitOfWork,
    registry: Registry,
    records: RecordRepository,
    resources: ResourceStore,
    calculations: ICalculationRuntime,
    relations: AuthorizedRelations,
    transitions: TaskBoardTransitions,
    options: OptionRuntime,
    validation: FieldValidation,
) -> WorkflowTaskRecords:
    writer = RecordWriter(
        uow,
        registry,
        records,
        RecordWriteAccess(workflow_tasks=True),
        resources=resources,
        options=options,
        validation=validation,
        calculations=calculations,
    )
    return WorkflowTaskRecords(registry, records, writer, relations, transitions)


def create_workflow_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(outbound_http_clients)
    provider.provide(WorkflowApiCatalogue)
    provider.provide(WorkflowWebhookPorts)
    provider.provide(WorkflowWebhooks)
    provider.provide(WorkflowTimerPlanner)
    provider.provide(WorkflowTimerPorts)
    provider.provide(WorkflowTimerHandler)
    provider.provide(EventConditionResources)
    provider.provide(event_conditions, provides=WorkflowEventConditions)
    provider.provide(workflow_event_deliveries, provides=WorkflowEventDeliveries)
    provider.provide(event_deliveries, provides=IEventDeliveries)
    provider.provide(WorkflowEventHandler)
    provider.provide(WorkflowEventPorts)
    provider.provide(WorkflowHttpTransport, provides=IWorkflowHttpTransport)
    provider.provide(WorkflowHttpWorker)
    provider.provide(PushWorker)
    provider.provide(worker_runtime, provides=WorkerRuntime)
    provider.provide(WorkflowRunStarter)
    provider.provide(WorkflowActionPorts)
    provider.provide(WorkflowActions)
    provider.provide(WorkflowRepository, provides=IWorkflowRepository)
    provider.provide(WorkflowValueValidation)
    provider.provide(WorkflowTaskMoves)
    provider.provide(WorkflowTaskSchedules)
    provider.provide(WorkflowTaskEffects)
    provider.provide(WorkflowPublication)
    provider.provide(WorkflowAdministration)
    provider.provide(WorkflowExecutionRepository, provides=IWorkflowExecutionRepository)
    provider.provide(WorkflowRecordEffects)
    provider.provide(WorkflowRecordOutputs)
    provider.provide(WorkflowRelationEffects)
    provider.provide(WorkflowStepScheduler)
    provider.provide(WorkflowExecutions)
    provider.provide(WorkflowExecutionPorts)
    provider.provide(WorkflowHumanRepository, provides=IWorkflowHumanRepository)
    provider.provide(workflow_task_records)
    provider.provide(WorkflowHumanPorts)
    provider.provide(WorkflowHumanTasks)
    provider.provide(WorkflowCalls)
    provider.provide(WorkflowStepPorts)
    provider.provide(WorkflowStepHandler)
    return provider
