"Project the authenticated user's own profile without granting access to other Users."

from dataclasses import replace
from uuid import UUID

from mp_crm.core.access.administration import CAPABILITIES, CAPABILITY_ACTIONS, permits
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at, is_administrator
from mp_crm.records.models import RecordResult
from mp_crm.records.operation_scope import record_operation


class SelfProfile:
    def __init__(
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        policies: IAccessRepository,
    ) -> None:
        self._uow = uow
        self._accounts = accounts
        self._policies = policies

    async def project(self, user_id: UUID) -> RecordResult:
        async def operation() -> RecordResult:
            user = await self._accounts.get(user_id)
            if user is None or blocked_at(user) is not None:
                raise AccessDeniedError
            policy = await self._policies.effective_policy(user_id)
            administrator = is_administrator(user)
            permissions = tuple(
                f"{capability}.{action}"
                for capability in CAPABILITIES
                for action in CAPABILITY_ACTIONS[capability]
                if administrator or permits(policy, capability, action)
            )
            # Self profile retains its dedicated access contract. Computed values
            # no longer inherit restrictions from their source fields.
            return replace(user, administrative_permissions=permissions)

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)
