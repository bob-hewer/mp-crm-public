"""Transactional account mutations, separate from SQL, hashing and HTTP."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import (
    IdentityAccessDeniedError,
    IdentityConflictError,
    IdentityNotFoundError,
    IdentityValidationError,
)
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.i_password_hasher import IPasswordHasher
from mp_crm.core.identity.user_state import account_type, blocked_at, is_administrator
from mp_crm.core.identity.validation import (
    normalize_display_name,
    normalize_email,
    validate_password,
    validate_version,
)
from mp_crm.records.field_editing import RecordEditGate
from mp_crm.records.models import RecordResult


class UserAdministration:
    def __init__(
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        passwords: IPasswordHasher,
        authorization: AdministrativeAuthorization,
        editing: RecordEditGate,
    ) -> None:
        self._uow = uow
        self._accounts = accounts
        self._authorization = authorization
        self._passwords = passwords
        self._editing = editing

    async def create(
        self, actor_id: UUID, *, email: str, display_name: str, password: str
    ) -> RecordResult:
        async def operation() -> RecordResult:
            normalized_email = normalize_email(email)
            normalized_name = normalize_display_name(display_name)
            validate_password(password)
            encoded_hash = await self._passwords.hash(password)
            await self._accounts.lock_administration()
            await self._authorization.require(actor_id, "users", "create")
            return await self._accounts.create(
                normalized_email,
                normalized_name,
                encoded_hash,
                administrator=False,
                actor_id=actor_id,
            )

        return await self._uow.execute(operation)

    async def set_blocked(
        self, actor_id: UUID, user_id: UUID, expected_version: int, *, blocked: bool
    ) -> RecordResult:
        async def operation() -> RecordResult:
            validate_version(expected_version)
            if type(blocked) is not bool:
                message = "blocked must be boolean"
                raise IdentityValidationError(message)
            await self._accounts.lock_administration()
            await self._authorization.require(actor_id, "users", "update")
            current = await self._accounts.get(user_id)
            if current is None:
                raise IdentityNotFoundError
            version = await self._editing.prepare(
                actor_id, current, {"blockedAt": blocked}, expected_version
            )
            user = await self._current(user_id, version)
            await self._protect_administrator(actor_id, user)
            if user_id == actor_id:
                message = "You cannot change your own access state"
                raise IdentityConflictError(message)
            if (blocked_at(user) is not None) == blocked:
                await self._editing.finish(user, {"blockedAt": blocked})
                return user
            if blocked and is_administrator(user):
                administrators = await self._accounts.get_administrators()
                if not any(
                    item.id != user.id and blocked_at(item) is None
                    for item in administrators
                ):
                    message = "The last active administrator cannot be blocked"
                    raise IdentityConflictError(message)
            return await self._accounts.set_blocked(
                user, blocked=blocked, actor_id=actor_id
            )

        return await self._uow.execute(operation)

    async def reset_password(
        self, actor_id: UUID, user_id: UUID, expected_version: int, *, password: str
    ) -> RecordResult:
        async def operation() -> RecordResult:
            validate_version(expected_version)
            validate_password(password)
            await self._accounts.lock_administration()
            await self._authorization.require(actor_id, "users", "update")
            user = await self._current(user_id, expected_version)
            await self._protect_administrator(actor_id, user)
            encoded_hash = await self._passwords.hash(password)
            return await self._accounts.replace_password(
                user, encoded_hash, actor_id=actor_id
            )

        return await self._uow.execute(operation)

    async def _protect_administrator(self, actor_id: UUID, user: RecordResult) -> None:
        if account_type(user) != "human":
            raise IdentityNotFoundError
        if is_administrator(user):
            actor = await self._accounts.get(actor_id)
            if actor is None or not is_administrator(actor):
                raise IdentityAccessDeniedError

    async def _current(self, user_id: UUID, expected_version: int) -> RecordResult:
        user = await self._accounts.get(user_id)
        if user is None:
            raise IdentityNotFoundError
        if user.version != expected_version:
            message = "User version conflict"
            raise IdentityConflictError(message)
        return user
