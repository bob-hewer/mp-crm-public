"""Operator HTTP receives only administrator-checked application services."""

from dataclasses import dataclass

from mp_crm.api.session_boundary import SessionHttpBoundary
from mp_crm.calculations.rebuild_actions import CalculationRebuildActions
from mp_crm.core.execution.audit_reader import AuditReader
from mp_crm.core.execution.job_administration import JobAdministration


@dataclass(frozen=True)
class ExecutionHttpServices:
    boundary: SessionHttpBoundary
    jobs: JobAdministration
    audit: AuditReader
    calculations: CalculationRebuildActions
