"""Typed collaborators used by the AuthorizedRecordCommands application service."""

from dataclasses import dataclass

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.booking_completion import BookingCompletion
from mp_crm.core.access.calculation_visibility import CalculationVisibility
from mp_crm.core.access.record_scope import RecordScope
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.access.resource_reservations import ReservationServices
from mp_crm.core.access.task_board_transitions import TaskBoardTransitions
from mp_crm.core.access.task_reminder_settings import TaskReminderSettings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_command_replay_repository import ICommandReplayRepository
from mp_crm.core.execution.task_deadline_jobs import TaskDeadlineJobs
from mp_crm.core.execution.task_repeat_scheduler import TaskRepeatScheduler
from mp_crm.records.writer import RecordWriter


@dataclass(frozen=True, slots=True)
class RecordCommandPorts:
    uow: IUnitOfWork
    authorization: RecordAuthorization
    writer: RecordWriter
    scope: RecordScope
    relations: AuthorizedRelations
    calculations: CalculationVisibility
    replays: ICommandReplayRepository
    repeats: TaskRepeatScheduler
    deadline_jobs: TaskDeadlineJobs
    board_transitions: TaskBoardTransitions
    booking_completion: BookingCompletion
    reservations: ReservationServices
    task_reminders: TaskReminderSettings
