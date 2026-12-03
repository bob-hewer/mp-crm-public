"""Persistence port for the system-account aggregate inside the caller's UoW."""

from typing import NotRequired, Protocol, TypedDict, Unpack
from uuid import UUID

from mp_crm.core.identity.i_account_lookup import IAccountLookup
from mp_crm.core.identity.models import AccountCredentials
from mp_crm.records.models import RecordResult


class AccountCreationOptions(TypedDict):
    administrator: bool
    username: NotRequired[str | None]
    actor_id: NotRequired[UUID | None]


class IAccountRepository(IAccountLookup, Protocol):
    async def get_credentials(self, email: str) -> AccountCredentials | None: ...

    async def get_administrators(self) -> list[RecordResult]: ...

    async def create(
        self,
        email: str,
        display_name: str,
        password_hash: str,
        **options: Unpack[AccountCreationOptions],
    ) -> RecordResult: ...

    async def set_blocked(
        self,
        user: RecordResult,
        *,
        blocked: bool,
        actor_id: UUID,
    ) -> RecordResult: ...

    async def replace_password(
        self,
        user: RecordResult,
        password_hash: str,
        *,
        actor_id: UUID,
        username: str | None = None,
    ) -> RecordResult: ...

    async def list(
        self, limit: int, offset: int, *, search: str | None = None
    ) -> list[RecordResult]: ...
