"""Administrative account queries return public snapshots only."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import (
    IdentityAccessDeniedError,
    IdentityNotFoundError,
    IdentityValidationError,
)
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import account_type
from mp_crm.records.models import RecordResult
from mp_crm.records.operation_scope import record_operation


class UserReader:
    def __init__(
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        authorization: AdministrativeAuthorization,
        records: RecordAuthorization,
    ) -> None:
        self._uow = uow
        self._accounts = accounts
        self._authorization = authorization
        self._records = records

    async def get(self, actor_id: UUID, user_id: UUID) -> RecordResult:
        async def operation() -> RecordResult:
            try:
                await self._authorization.require(actor_id, "users", "read")
            except IdentityAccessDeniedError:
                decision = await self._records.resolve(actor_id, "User", reference=True)
                decision.require("read")
            else:
                decision = None
            user = await self._accounts.get(user_id)
            if user is None or account_type(user) != "human":
                raise IdentityNotFoundError
            return decision.public_record(user) if decision is not None else user

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)

    async def list(
        self,
        actor_id: UUID,
        *,
        limit: int = 50,
        offset: int = 0,
        search: str | None = None,
    ) -> list[RecordResult]:
        maximum_limit = 100
        if type(limit) is not int or not 1 <= limit <= maximum_limit:
            message = "limit must be an integer between 1 and 100"
            raise IdentityValidationError(message)
        if type(offset) is not int or offset < 0:
            message = "offset must be a non-negative integer"
            raise IdentityValidationError(message)

        async def operation() -> list[RecordResult]:
            await self._authorization.require(actor_id, "users", "read")
            return await self._accounts.list(limit, offset, search=search)

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)
