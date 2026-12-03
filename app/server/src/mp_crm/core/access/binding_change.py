"""One versioned assignment command, independent of its HTTP transport."""

from dataclasses import dataclass
from uuid import UUID

from mp_crm.core.access.models import BindingKind


@dataclass(frozen=True, slots=True)
class BindingChange:
    kind: BindingKind
    source_id: UUID
    target_id: UUID
    expected_policy_revision: int
    enabled: bool
