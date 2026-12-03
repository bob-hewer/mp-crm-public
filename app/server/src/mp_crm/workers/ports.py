"""Typed collaborators used by the WorkerHost application service."""

from dataclasses import dataclass

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


@dataclass(frozen=True, slots=True)
class WorkerPorts:
    transactions: SqlAlchemyUnitOfWork
    application: IUnitOfWork
    repository: IJobRepository
    handlers: HandlerRegistry
    accounts: IAccountRepository
    recorder: IChangeRecorder
