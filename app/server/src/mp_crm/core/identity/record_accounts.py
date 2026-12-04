"""Compose account commands from the existing record API and credential port."""

import builtins
from datetime import UTC, datetime
from typing import Unpack
from uuid import UUID

from mp_crm.core.execution.task_notification_schedule import TaskNotificationScheduler
from mp_crm.core.identity.errors import IdentityConflictError
from mp_crm.core.identity.i_account_lookup import IAccountLookup
from mp_crm.core.identity.i_account_repository import AccountCreationOptions
from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.core.identity.models import AccountCredentials
from mp_crm.core.identity.user_state import (
    USER_ENTITY_KEY,
    account_type,
    credential_version,
)
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.models import RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter


class RecordAccounts:
    """No User SQL, column mapper, profile schema or independent transaction here."""

    def __init__(  # noqa: PLR0913 - explicit account and scheduling ports
        self,
        reader: RecordReader,
        writer: RecordWriter,
        credentials: ICredentialRepository,
        lookup: IAccountLookup,
        preferences: IPreferenceRepository,
        notifications: TaskNotificationScheduler,
    ) -> None:
        self._reader = reader
        self._writer = writer
        self._credentials = credentials
        self._lookup = lookup
        self._preferences = preferences
        self._notifications = notifications

    async def lock_administration(self) -> None:
        await self._lookup.lock_administration()

    async def get(self, user_id: UUID) -> RecordResult | None:
        return await self._lookup.get(user_id)

    async def list(
        self, limit: int, offset: int, *, search: str | None = None
    ) -> builtins.list[RecordResult]:
        return await self._reader.list(
            USER_ENTITY_KEY,
            limit,
            offset,
            sort_field="displayName",
            search=search,
            filters=[{"field": "accountType", "op": "eq", "value": "human"}],
        )

    async def get_credentials(self, email: str) -> AccountCredentials | None:
        records = await self._reader.list(
            USER_ENTITY_KEY,
            1,
            0,
            filters=[
                {
                    "field": "email" if "@" in email else "username",
                    "op": "eq",
                    "value": email,
                }
            ],
        )
        if not records:
            return None
        user = records[0]
        if account_type(user) != "human":
            return None
        encoded = await self._credentials.get_hash(user.id)
        return None if encoded is None else AccountCredentials(user, encoded)

    async def get_administrators(self) -> builtins.list[RecordResult]:
        result: builtins.list[RecordResult] = []
        page_size = 100
        while True:
            page = await self._reader.list(
                USER_ENTITY_KEY,
                page_size,
                len(result),
                filters=[
                    {"field": "isSystemAdministrator", "op": "eq", "value": True},
                    {"field": "accountType", "op": "eq", "value": "human"},
                ],
            )
            result.extend(page)
            if len(page) < page_size:
                return result

    async def create(
        self,
        email: str,
        display_name: str,
        password_hash: str,
        **options: Unpack[AccountCreationOptions],
    ) -> RecordResult:
        # Account commands already hold the administration lock. The declared
        # unique index additionally protects integrity in PostgreSQL.
        count = await self._reader.count(
            USER_ENTITY_KEY,
            filters=[{"field": "email", "op": "eq", "value": email}],
        )
        if count:
            message = "User could not be created: account already exists"
            raise IdentityConflictError(message)
        username = options.get("username")
        user = await self._writer.create(
            USER_ENTITY_KEY,
            {
                "email": email,
                **({"username": username} if username is not None else {}),
                "displayName": display_name,
                "isSystemAdministrator": options["administrator"],
            },
            actor_id=options.get("actor_id"),
        )
        await self._credentials.insert(user.id, password_hash)
        await self._start_digest(user.id)
        return user

    async def _start_digest(self, user_id: UUID) -> None:
        state = await self._preferences.get(user_id)
        await self._notifications.update_digest(user_id, {}, state.values)

    async def set_blocked(
        self, user: RecordResult, *, blocked: bool, actor_id: UUID
    ) -> RecordResult:
        values: dict[str, object] = {
            "blockedAt": datetime.now(UTC).isoformat() if blocked else None,
        }
        if blocked:
            # Once blocked, old sessions stay invalid even after unblocking.
            values["credentialVersion"] = credential_version(user) + 1
        updated = await self._writer.update(
            USER_ENTITY_KEY, user.id, user.version, values, actor_id=actor_id
        )
        if not blocked:
            await self._start_digest(user.id)
        return updated

    async def replace_password(
        self,
        user: RecordResult,
        password_hash: str,
        *,
        actor_id: UUID,
        username: str | None = None,
    ) -> RecordResult:
        values: dict[str, object] = {"credentialVersion": credential_version(user) + 1}
        if username is not None:
            values["username"] = username
        updated = await self._writer.update(
            USER_ENTITY_KEY,
            user.id,
            user.version,
            values,
            actor_id=actor_id,
        )
        await self._credentials.replace(user.id, password_hash)
        return updated
