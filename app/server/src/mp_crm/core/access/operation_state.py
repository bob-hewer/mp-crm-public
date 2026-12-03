"""Access values owned by one active, fenced application transaction."""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessSchemaError

if TYPE_CHECKING:
    from collections.abc import Generator
    from uuid import UUID

    from mp_crm.core.access.access_plan import EffectiveAccessPlan
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.core.access.i_access_repository import IAccessRepository
    from mp_crm.core.access.models import PolicyState
    from mp_crm.core.identity.i_account_lookup import IAccountLookup
    from mp_crm.records.models import ObjectDefinition, RecordResult
    from mp_crm.relations.graph import RelationGraph


class AccessOperationState:
    def __init__(self) -> None:
        self.accounts: dict[UUID, RecordResult | None] = {}
        self.policies: dict[UUID, PolicyState] = {}
        self.groups: dict[UUID, tuple[UUID, ...]] = {}
        self.policy_revision: int | None = None
        self.definitions: tuple[ObjectDefinition, ...] | None = None
        self.graph: RelationGraph | None = None
        self.model_revision = ""
        self.reference_policies: dict[tuple[UUID, str], PolicyState] = {}
        self.plans: dict[tuple[UUID, str | None], EffectiveAccessPlan] = {}
        self.decisions: dict[tuple[UUID, str, bool, bool], RecordDecision] = {}


async def account_in_operation(
    actor_id: UUID, accounts: IAccountLookup, policies: IAccessRepository
) -> tuple[AccessOperationState, RecordResult | None]:
    """Reuse a database account read, never a caller/session-supplied authority."""
    state = await policies.operation_state()
    if actor_id not in state.accounts:
        if prepared_operation_state() is not None:
            message = "Actor is not part of the prepared authentication context"
            raise AccessSchemaError(message)
        await accounts.lock_administration()
        state.accounts[actor_id] = await accounts.get(actor_id)
    return state, state.accounts[actor_id]


_PREPARED_STATE: ContextVar[AccessOperationState | None] = ContextVar(
    "prepared_access_operation", default=None
)


def prepared_operation_state() -> AccessOperationState | None:
    return _PREPARED_STATE.get()


@contextmanager
def prepared_access_scope(state: AccessOperationState) -> Generator[None]:
    token = _PREPARED_STATE.set(state)
    try:
        yield
    finally:
        _PREPARED_STATE.reset(token)
