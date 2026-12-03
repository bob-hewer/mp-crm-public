"""Authenticated user API composes existing administration inside session access."""

from uuid import UUID

from mp_crm.core.auth.models import AuthenticatedSession
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.identity.user_profile_editor import UserProfileEditor
from mp_crm.core.identity.user_reader import UserReader
from mp_crm.records.models import RecordResult
from mp_crm.records.operation_scope import record_operation


class AuthenticatedUsers:
    def __init__(
        self,
        access: SessionAccess,
        reader: UserReader,
        administration: UserAdministration,
        profiles: UserProfileEditor,
    ) -> None:
        self._access = access
        self._reader = reader
        self._administration = administration
        self._profiles = profiles

    async def get(self, token: str | None, user_id: UUID) -> RecordResult:
        async def read(context: AuthenticatedSession) -> RecordResult:
            return await self._reader.get(context.user.id, user_id)

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._access.execute(token, read, read=True)

    async def list_users(
        self,
        token: str | None,
        *,
        limit: int = 50,
        offset: int = 0,
        search: str | None = None,
    ) -> list[RecordResult]:
        async def read(context: AuthenticatedSession) -> list[RecordResult]:
            return await self._reader.list(
                context.user.id, limit=limit, offset=offset, search=search
            )

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._access.execute(token, read, read=True)

    async def create(
        self,
        token: str | None,
        csrf_token: str | None,
        *,
        email: str,
        display_name: str,
        password: str,
    ) -> RecordResult:
        async def create(context: AuthenticatedSession) -> RecordResult:
            return await self._administration.create(
                context.user.id,
                email=email,
                display_name=display_name,
                password=password,
            )

        return await self._access.execute(
            token, create, csrf_token=csrf_token, mutation=True
        )

    async def set_blocked(
        self,
        token: str | None,
        csrf_token: str | None,
        user_id: UUID,
        expected_version: int,
        *,
        blocked: bool,
    ) -> RecordResult:
        async def change(context: AuthenticatedSession) -> RecordResult:
            return await self._administration.set_blocked(
                context.user.id,
                user_id,
                expected_version,
                blocked=blocked,
            )

        return await self._access.execute(
            token, change, csrf_token=csrf_token, mutation=True
        )

    async def reset_password(
        self,
        token: str | None,
        csrf_token: str | None,
        user_id: UUID,
        expected_version: int,
        *,
        password: str,
    ) -> RecordResult:
        async def change(context: AuthenticatedSession) -> RecordResult:
            return await self._administration.reset_password(
                context.user.id,
                user_id,
                expected_version,
                password=password,
            )

        return await self._access.execute(
            token, change, csrf_token=csrf_token, mutation=True
        )

    async def update_profile(  # noqa: PLR0913 - authenticated versioned profile command
        self,
        token: str | None,
        csrf_token: str | None,
        user_id: UUID,
        expected_version: int,
        *,
        values: dict[str, object],
        title_locale: str = "en",
    ) -> RecordResult:
        async def change(context: AuthenticatedSession) -> RecordResult:
            return await self._profiles.update(
                context.user.id,
                user_id,
                expected_version,
                values,
                title_locale=title_locale,
            )

        return await self._access.execute(
            token, change, csrf_token=csrf_token, mutation=True
        )
