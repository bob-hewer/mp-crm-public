"Execution composition; static subscriptions start empty, not with hidden automation."

from dishka import Provider, Scope

from mp_crm.api.execution_services import ExecutionHttpServices
from mp_crm.bootstrap.execution_factories import (
    audit_repository,
    calculation_rebuild_actions,
    durable_jobs,
    job_administration,
)
from mp_crm.calculations.rebuild import ICalculationRebuild
from mp_crm.calculations.rebuild_actions import CalculationRebuildActions
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.execution.audit_reader import AuditReader
from mp_crm.core.execution.domain_events import DomainEvents
from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.i_audit_repository import IAuditRepository
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_command_replay_repository import ICommandReplayRepository
from mp_crm.core.execution.i_event_deliveries import IEventDeliveries
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.execution.subscriptions import SubscriptionRegistry
from mp_crm.core.execution.task_deadline_jobs import TaskDeadlineJobs
from mp_crm.core.execution.task_notification_schedule import TaskNotificationScheduler
from mp_crm.core.execution.task_repeat_scheduler import TaskRepeatScheduler
from mp_crm.core.execution.user_notifications import IUserNotificationRepository
from mp_crm.core.integrations.models import WEBHOOK_HANDLER
from mp_crm.core.workflows.execution_models import WORKFLOW_HANDLER
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.http_models import HTTP_WORKFLOW_HANDLER
from mp_crm.orm.calculations.rebuild import CalculationRebuild
from mp_crm.orm.execution.command_replay_repository import CommandReplayRepository
from mp_crm.orm.execution.history_retention import ExecutionHistoryRetention
from mp_crm.orm.execution.journal import TransactionJournal
from mp_crm.orm.execution.queue import JobRepository
from mp_crm.orm.push_delivery import PushSubscriptions
from mp_crm.orm.task_recurrence import TaskRepeatRepository
from mp_crm.orm.task_reminders import TaskReminderRepository
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.user_notifications import UserNotificationRepository
from mp_crm.records.generated_field_fill import GeneratedFieldFillActions
from mp_crm.records.task_recurrence import ITaskRepeatRepository
from mp_crm.records.task_reminders import ITaskReminderRepository
from mp_crm.workers.calculation_rebuild import CalculationRebuildHandler
from mp_crm.workers.command_replay_cleanup import CommandReplayCleanupWorker
from mp_crm.workers.generated_field_fill import GeneratedFieldFillHandler
from mp_crm.workers.history_cleanup import ExecutionHistoryCleanupWorker
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.ports import WorkerPorts
from mp_crm.workers.record_trash_cleanup import RecordTrashCleanupWorker
from mp_crm.workers.record_trash_purge import RecordTrashPurgeHandler
from mp_crm.workers.record_update import RecordUpdateHandler
from mp_crm.workers.task_notification import TaskNotificationHandler
from mp_crm.workers.task_repeat import TaskRepeatHandler
from mp_crm.workers.workflow import WorkflowStepHandler
from mp_crm.workers.workflow_event import WorkflowEventHandler
from mp_crm.workers.workflow_timer import WorkflowTimerHandler


def _subscriptions() -> SubscriptionRegistry:
    # Application modules may supply versioned static subscriptions here. No database
    # code loading.
    return SubscriptionRegistry()


def _handlers(  # noqa: PLR0913 - statically registered internal owners
    commands: AuthorizedRecordCommands,
    workflows: WorkflowStepHandler,
    events: WorkflowEventHandler,
    timers: WorkflowTimerHandler,
    calculations: CalculationRebuildHandler,
    generated_fields: GeneratedFieldFillHandler,
    trash: RecordTrashPurgeHandler,
    repeats: TaskRepeatHandler,
    notifications: TaskNotificationHandler,
    executions: WorkflowExecutions,
) -> HandlerRegistry:
    return HandlerRegistry(
        (
            RecordUpdateHandler(commands),
            workflows,
            events,
            timers,
            calculations,
            generated_fields,
            trash,
            repeats,
            notifications,
        ),
        external=(HTTP_WORKFLOW_HANDLER, WEBHOOK_HANDLER),
        cancellations={
            WORKFLOW_HANDLER: executions.cancel_delivery,
            HTTP_WORKFLOW_HANDLER: executions.cancel_delivery,
        },
    )


def _journal(
    uow: SqlAlchemyUnitOfWork,
    subscriptions: SubscriptionRegistry,
    deliveries: IEventDeliveries,
) -> TransactionJournal:
    return TransactionJournal(uow, subscriptions, deliveries)


def _recorder(journal: TransactionJournal) -> IChangeRecorder:
    return journal


def create_execution_provider() -> Provider:
    provider = Provider(scope=Scope.APP)
    provider.provide(CalculationRebuild, provides=ICalculationRebuild)
    provider.provide(CalculationRebuildHandler)
    provider.provide(GeneratedFieldFillActions)
    provider.provide(GeneratedFieldFillHandler)
    provider.provide(calculation_rebuild_actions, provides=CalculationRebuildActions)
    provider.provide(_subscriptions, provides=SubscriptionRegistry)
    provider.provide(JobRepository, provides=IJobRepository)
    provider.provide(TaskRepeatRepository, provides=ITaskRepeatRepository)
    provider.provide(TaskRepeatScheduler)
    provider.provide(TaskRepeatHandler)
    provider.provide(TaskReminderRepository, provides=ITaskReminderRepository)
    provider.provide(PushSubscriptions)
    provider.provide(UserNotificationRepository, provides=IUserNotificationRepository)
    provider.provide(TaskNotificationScheduler)
    provider.provide(TaskNotificationHandler)
    provider.provide(TaskDeadlineJobs)
    provider.provide(CommandReplayRepository, provides=ICommandReplayRepository)
    provider.provide(CommandReplayCleanupWorker)
    provider.provide(ExecutionHistoryRetention)
    provider.provide(ExecutionHistoryCleanupWorker)
    provider.provide(RecordTrashCleanupWorker)
    provider.provide(RecordTrashPurgeHandler)
    provider.provide(audit_repository, provides=IAuditRepository)
    provider.provide(_journal, provides=TransactionJournal)
    provider.provide(_recorder, provides=IChangeRecorder)
    provider.provide(_handlers, provides=HandlerRegistry)
    provider.provide(durable_jobs, provides=DurableJobs)
    provider.provide(DomainEvents)
    provider.provide(AuditReader)
    provider.provide(job_administration, provides=JobAdministration)
    provider.provide(ExecutionHttpServices)
    provider.provide(WorkerPorts)
    provider.provide(WorkerHost)
    return provider
