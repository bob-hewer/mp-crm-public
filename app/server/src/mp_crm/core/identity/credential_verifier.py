"""Verify a password without creating a session or exposing an HTTP login."""

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentityValidationError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_password_hasher import IPasswordHasher
from mp_crm.core.identity.models import AccountCredentials
from mp_crm.core.identity.user_state import blocked_at
from mp_crm.core.identity.validation import normalize_identifier, validate_password
from mp_crm.records.models import RecordResult
from mp_crm.records.operation_scope import record_operation


class CredentialVerifier:
    def __init__(
        self, uow: IUnitOfWork, accounts: IAccountRepository, passwords: IPasswordHasher
    ) -> None:
        self._uow = uow
        self._accounts = accounts
        self._passwords = passwords

    async def verify(self, email: str, password: str) -> RecordResult | None:
        try:
            email = normalize_identifier(email)
            validate_password(password, new_password=False)
        except IdentityValidationError:
            return None

        async def read() -> AccountCredentials | None:
            return await self._accounts.get_credentials(email)

        with record_operation(frozenset({"User", "Group", "Role"})):
            candidate = await self._uow.execute(read, read=True)
        if candidate is None:
            await self._passwords.dummy_verify(password)
            return None
        verified = await self._passwords.verify(password, candidate.password_hash)
        if not verified or blocked_at(candidate.user) is not None:
            return None

        # A top-level call releases its read transaction before password work.
        # Nested calls keep the caller's UoW. Recheck state and hash in either case;
        # a future session issuer must also check state when inserting a session.
        async def recheck() -> RecordResult | None:
            current = await self._accounts.get_credentials(email)
            if (
                current is None
                or current.user.id != candidate.user.id
                or current.user.version != candidate.user.version
                or current.password_hash != candidate.password_hash
                or blocked_at(current.user) is not None
            ):
                return None
            return current.user

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(recheck, read=True)
