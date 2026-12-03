"""Schema concurrency fence shared by every public metadata-driven mutation."""

from mp_crm.core.access.decision import RecordDecision
from mp_crm.records.errors import fail_model_conflict


def require_model_revision(decision: RecordDecision, expected: str) -> None:
    if expected != decision.model_revision:
        fail_model_conflict()
