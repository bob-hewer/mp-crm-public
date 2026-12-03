"""Provision protected platform roles using generic records and shared policies."""

from mp_crm.core.access.errors import AccessValidationError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission, RecordAction
from mp_crm.core.access.validation import canonical_rules
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.projection import translation_overrides
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.models import RecordResult
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter

COMMON_ROLE_KEY = "common"
COMMON_ACTIONS: tuple[RecordAction, ...] = (
    "read",
    "create",
    "update",
    "relate",
    "assign",
    "read_feed",
    "comment",
    "attach",
)
COMMON_MODULE = Permission("$admin.crm", "read", "all")
COMMON_PERMISSIONS = (
    COMMON_MODULE,
    *(Permission("*", action, "all") for action in COMMON_ACTIONS),
)


def require_mutable_role(record: RecordResult) -> None:
    if record.values.get("systemKey") is not None:
        message = "Системная роль управляется автоматически"
        raise AccessValidationError(message)


class SystemRoles:
    def __init__(  # noqa: PLR0913 - role persistence, policy and installation wording
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        reader: RecordReader,
        writer: RecordWriter,
        repository: IAccessRepository,
        configuration: IConfigurationRepository,
        preferences: IPreferenceRepository,
    ) -> None:
        self._uow, self._accounts = uow, accounts
        self._reader, self._writer, self._repository = reader, writer, repository
        self._configuration, self._preferences = configuration, preferences

    async def _name(self) -> str:
        locale = str((await self._preferences.defaults())["language"])
        resources = await self._configuration.resources()
        return ui_message(
            locale,
            "commonRoleName",
            translation_overrides(resources["translations"], locale),
        )

    async def ensure(self) -> RecordResult:
        async def operation() -> RecordResult:
            await self._accounts.lock_administration()
            records = await self._reader.list(
                "Role",
                1,
                0,
                filters=[
                    {
                        "field": "systemKey",
                        "op": "eq",
                        "value": COMMON_ROLE_KEY,
                    }
                ],
            )
            role = (
                records[0]
                if records
                else await self._writer.create(
                    "Role",
                    {
                        "name": await self._name(),
                        "systemKey": COMMON_ROLE_KEY,
                    },
                )
            )
            if canonical_rules(
                await self._repository.role_policy(role.id)
            ) != canonical_rules(COMMON_PERMISSIONS):
                await self._repository.replace_policy(role.id, COMMON_PERMISSIONS)
                await self._repository.advance_revision()
            return role

        return await self._uow.execute(operation)
