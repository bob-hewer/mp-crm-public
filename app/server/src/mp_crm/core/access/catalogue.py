"""Administer Group and Role through generic records, not dedicated entity SQL."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.errors import AccessValidationError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import AccessEntity, PermissionAction
from mp_crm.core.access.system_roles import require_mutable_role
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.validation import validate_version
from mp_crm.records.models import RecordResult
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter


class AccessCatalogue:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        reader: RecordReader,
        writer: RecordWriter,
        repository: IAccessRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._reader = reader
        # Bootstrap injects a writer with Group/Role system-command capability.
        self._writer = writer
        self._repository = repository

    async def _authorize(
        self, actor_id: UUID, entity: AccessEntity, action: PermissionAction = "read"
    ) -> None:
        await self._authorization.require(actor_id, "roles", action)
        if entity not in {"Group", "Role"}:
            message = "Access catalogue supports only Group and Role"
            raise AccessValidationError(message)

    async def get(
        self, actor_id: UUID, entity: AccessEntity, record_id: UUID
    ) -> RecordResult:
        async def operation() -> RecordResult:
            await self._authorize(actor_id, entity)
            return await self._reader.get(entity, record_id)

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)

    async def list_records(
        self,
        actor_id: UUID,
        entity: AccessEntity,
        *,
        limit: int = 50,
        offset: int = 0,
        search: str | None = None,
    ) -> list[RecordResult]:
        async def operation() -> list[RecordResult]:
            await self._authorize(actor_id, entity)
            return await self._reader.list(
                entity, limit, offset, sort_field="name", search=search
            )

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)

    @staticmethod
    def _ordinary(values: dict[str, object]) -> None:
        if "disabled" in values or "systemKey" in values:
            message = "Use the access-state command to change disabled"
            raise AccessValidationError(message)

    async def create(
        self,
        actor_id: UUID,
        entity: AccessEntity,
        values: dict[str, object],
        *,
        record_id: UUID | None = None,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            await self._authorize(actor_id, entity, "create")
            self._ordinary(values)
            record = await self._writer.create(
                entity, values, actor_id=actor_id, record_id=record_id
            )
            await self._repository.advance_revision()
            return record

        return await self._uow.execute(operation)

    async def update(  # noqa: PLR0913 - versioned catalogue mutation and title locale
        self,
        actor_id: UUID,
        entity: AccessEntity,
        record_id: UUID,
        expected_version: int,
        values: dict[str, object],
        *,
        title_locale: str = "en",
    ) -> RecordResult:
        async def operation() -> RecordResult:
            validate_version(expected_version)
            await self._authorize(actor_id, entity, "update")
            self._ordinary(values)
            # Additional custom fields pass unchanged to the generic record writer.
            if entity == "Role":
                require_mutable_role(await self._reader.get(entity, record_id))
            return await self._writer.update(
                entity,
                record_id,
                expected_version,
                values,
                actor_id=actor_id,
                title_locale=title_locale,
            )

        return await self._uow.execute(operation)

    async def set_disabled(
        self,
        actor_id: UUID,
        entity: AccessEntity,
        record_id: UUID,
        expected_version: int,
        *,
        disabled: bool,
    ) -> RecordResult:
        async def operation() -> RecordResult:
            validate_version(expected_version)
            await self._authorize(actor_id, entity, "update")
            before = await self._reader.get(entity, record_id)
            if entity == "Role":
                require_mutable_role(before)
            updated = await self._writer.update(
                entity,
                record_id,
                expected_version,
                {"disabled": disabled},
                actor_id=actor_id,
            )
            if updated.version != before.version:
                await self._repository.advance_revision()
            return updated

        return await self._uow.execute(operation)
