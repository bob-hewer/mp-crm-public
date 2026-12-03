"""Administrative profile edits use generic fields and the unprivileged writer."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentityNotFoundError, IdentityValidationError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import USER_ENTITY_KEY, account_type
from mp_crm.core.identity.validation import (
    normalize_display_name,
    validate_version,
)
from mp_crm.records.models import RecordResult
from mp_crm.records.writer import RecordWriter


class UserProfileEditor:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        writer: RecordWriter,
        accounts: IAccountRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._writer = writer
        self._accounts = accounts

    async def update(
        self,
        actor_id: UUID,
        user_id: UUID,
        expected_version: int,
        values: dict[str, object],
        *,
        title_locale: str = "en",
    ) -> RecordResult:
        async def operation() -> RecordResult:
            validate_version(expected_version)
            user = await self._accounts.get(user_id)
            if user is None or account_type(user) != "human":
                raise IdentityNotFoundError
            if actor_id != user_id:
                await self._authorization.require(actor_id, "users", "update")
            if "displayName" in values and values["displayName"] not in (None, ""):
                values["displayName"] = normalize_display_name(values["displayName"])
            if "username" in values:
                message = "Логин можно изменить только по ссылке сброса пароля"  # noqa: RUF001 - Russian public message.
                raise IdentityValidationError(message)
            # Ordinary writer: cannot alter readonly system fields or credentials.
            return await self._writer.update(
                USER_ENTITY_KEY,
                user_id,
                expected_version,
                values,
                actor_id=actor_id,
                title_locale=title_locale,
            )

        return await self._uow.execute(operation)
