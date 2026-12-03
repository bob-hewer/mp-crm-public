"""The single account-state lookup delegates values and visibility to record reads."""

from uuid import UUID

from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.core.identity.user_state import USER_ENTITY_KEY
from mp_crm.records.models import RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.selection import RecordSelection


class AccountLookup:
    def __init__(
        self, reader: RecordReader, credentials: ICredentialRepository
    ) -> None:
        self._reader, self._credentials = reader, credentials

    async def lock_administration(self) -> None:
        await self._credentials.lock_administration()

    async def get(self, user_id: UUID) -> RecordResult | None:
        # Absence is an authentication result, not an exception that poisons a
        # composed UoW before its owner can reject an unauthenticated request.
        rows = await self._reader.list(
            USER_ENTITY_KEY, 1, 0, selection=RecordSelection(record_ids=(user_id,))
        )
        return rows[0] if rows else None
