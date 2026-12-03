"""Account-administration policy, shared by readers and writers."""

from uuid import UUID

from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at, is_administrator
from mp_crm.records.models import RecordResult


async def require_administrator(
    repository: IAccountRepository,
    actor_id: UUID,
) -> RecordResult:
    """Resolve the trusted actor ID from storage; never trust a caller-supplied flag."""
    actor = await repository.get(actor_id)
    if actor is None or blocked_at(actor) is not None or not is_administrator(actor):
        raise IdentityAccessDeniedError
    return actor
