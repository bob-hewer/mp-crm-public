"""Resolve calculation dependencies without introspecting typing-only imports."""

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.execution.task_deadline_jobs import TaskDeadlineJobs
from mp_crm.orm.calculations.runtime import CalculationRuntime
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry


def calculation_runtime(
    uow: SqlAlchemyUnitOfWork,
    registry: Registry,
    deadline_jobs: TaskDeadlineJobs,
) -> ICalculationRuntime:
    """Reuse the existing coordinator and registry; do not create another UoW."""
    return CalculationRuntime(uow, registry, deadline_jobs)
