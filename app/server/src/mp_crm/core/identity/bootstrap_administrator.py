"""Explicit, idempotent initial-admin command; never a password reset backdoor."""

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentityConflictError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_password_hasher import IPasswordHasher
from mp_crm.core.identity.models import BootstrapResult
from mp_crm.core.identity.user_state import account_email, blocked_at
from mp_crm.core.identity.validation import (
    normalize_display_name,
    normalize_email,
    normalize_email_for_lookup,
    normalize_username,
    validate_password,
)


class BootstrapAdministrator:
    def __init__(
        self, uow: IUnitOfWork, accounts: IAccountRepository, passwords: IPasswordHasher
    ) -> None:
        self._uow = uow
        self._accounts = accounts
        self._passwords = passwords

    async def execute(
        self,
        *,
        email: str,
        display_name: str,
        password: str,
        username: str | None = None,
        only_if_absent: bool = False,
    ) -> BootstrapResult:
        async def operation() -> BootstrapResult:
            # Under the administration lock, distinguish a new address from an
            # identifier used to find the administrator already on disk.
            await self._accounts.lock_administration()
            administrators = await self._accounts.get_administrators()
            if only_if_absent and administrators:
                return BootstrapResult(user=administrators[0], created=False)
            normalized_email = (
                normalize_email_for_lookup(email)
                if administrators
                else normalize_email(email)
            )
            normalized_name = normalize_display_name(display_name)
            login = normalize_username(username) if username is not None else None
            validate_password(password)
            if administrators:
                for user in administrators:
                    if (
                        account_email(user) == normalized_email
                        and blocked_at(user) is None
                    ):
                        return BootstrapResult(user=user, created=False)
                message = "An administrator already exists; bootstrap made no changes"
                raise IdentityConflictError(message)
            encoded_hash = await self._passwords.hash(password)
            user = await self._accounts.create(
                normalized_email,
                normalized_name,
                encoded_hash,
                administrator=True,
                username=login,
            )
            return BootstrapResult(user=user, created=True)

        return await self._uow.execute(operation)
