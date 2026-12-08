"""Registration of the first human administrator on a clean installation."""

from typing import Protocol

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.errors import IdentityConflictError
from mp_crm.core.identity.i_account_repository import IAccountRepository


class IInitialSetupRepository(Protocol):
    async def is_pending(self) -> bool: ...

    async def complete(self) -> None: ...


class InitialSetup:
    def __init__(
        self,
        uow: IUnitOfWork,
        repository: IInitialSetupRepository,
        accounts: IAccountRepository,
        bootstrap: BootstrapAdministrator,
    ) -> None:
        self._uow = uow
        self._repository = repository
        self._accounts = accounts
        self._bootstrap = bootstrap

    async def _can_register(self) -> bool:
        # The account repository lists human accounts only. Factory-created
        # system identities must not consume the first registration.
        return await self._repository.is_pending() and not await self._accounts.list(
            limit=1, offset=0
        )

    async def pending(self) -> bool:
        return await self._uow.execute(self._can_register, read=True)

    async def claim(
        self,
        *,
        email: str,
        display_name: str,
        password: str,
        username: str | None = None,
    ) -> None:
        async def operation() -> None:
            # Account creation and closing setup join this transaction. Every
            # competing administrator command uses the same lock.
            await self._accounts.lock_administration()
            if not await self._can_register():
                message = "Initial administrator setup is closed"
                raise IdentityConflictError(message)
            result = await self._bootstrap.execute(
                email=email,
                display_name=display_name,
                password=password,
                username=username,
                only_if_absent=True,
            )
            if not result.created:
                message = "An administrator already exists"
                raise IdentityConflictError(message)
            await self._repository.complete()

        await self._uow.execute(operation)
