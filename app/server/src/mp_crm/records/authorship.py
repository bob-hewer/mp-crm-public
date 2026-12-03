"""Automation edits show System while trusted execution keeps the initiating actor."""

from uuid import UUID

from mp_crm.core.execution.context import current_context, ensure_context
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID


def mutation_author(actor_id: UUID | None) -> UUID | None:
    with ensure_context():
        context = current_context()
        return (
            SYSTEM_USER_ID if context.origin in {"workflow", "schedule"} else actor_id
        )
