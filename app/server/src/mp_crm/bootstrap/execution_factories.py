"""Runtime-resolvable factories for execution services with postponed annotations."""

from mp_crm.calculations.rebuild import ICalculationRebuild
from mp_crm.calculations.rebuild_actions import CalculationRebuildActions
from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.i_audit_repository import IAuditRepository
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.orm.execution.audit_repository import AuditRepository
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


def calculation_rebuild_actions(
    uow: IUnitOfWork,
    authorization: AdministrativeAuthorization,
    jobs: DurableJobs,
    calculations: ICalculationRebuild,
) -> CalculationRebuildActions:
    return CalculationRebuildActions(uow, authorization, jobs, calculations)


def audit_repository(uow: SqlAlchemyUnitOfWork) -> IAuditRepository:
    """Read through the same transaction coordinator as the rest of persistence."""
    return AuditRepository(uow)


def durable_jobs(
    uow: IUnitOfWork,
    repository: IJobRepository,
    handlers: HandlerRegistry,
    recorder: IChangeRecorder,
) -> DurableJobs:
    """Keep the application transaction, queue and journal bindings unchanged."""
    return DurableJobs(uow, repository, handlers, recorder)


def job_administration(  # noqa: PLR0913 - explicit operator boundary and installed capabilities
    uow: IUnitOfWork,
    authorization: AdministrativeAuthorization,
    repository: IJobRepository,
    jobs: DurableJobs,
    recorder: IChangeRecorder,
    handlers: HandlerRegistry,
) -> JobAdministration:
    """Construct the existing administrator boundary, never a bypass service."""
    return JobAdministration(uow, authorization, repository, jobs, recorder, handlers)
