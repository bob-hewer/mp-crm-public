"""Audit history is administrator-only until historical field/row policies exist."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_text
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.i_audit_repository import IAuditRepository

MAX_PAGE_SIZE = 100
MAX_PAGE_OFFSET = 1000000
MAX_OBJECT_KEY_LENGTH = 96


class AuditReader:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        repository: IAuditRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._repository = repository

    async def page(
        self,
        actor_id: UUID,
        *,
        limit: int = 50,
        offset: int = 0,
        object_key: str | None = None,
        record_id: UUID | None = None,
    ) -> tuple[dict[str, object], ...]:
        async def operation() -> tuple[dict[str, object], ...]:
            await self._authorization.require(actor_id, "audit")
            if (
                type(limit) is not int
                or not 1 <= limit <= MAX_PAGE_SIZE
                or type(offset) is not int
                or not 0 <= offset <= MAX_PAGE_OFFSET
            ):
                raise ExecutionValidationError
            if object_key is not None and (
                not is_text(object_key)
                or not 1 <= len(object_key) <= MAX_OBJECT_KEY_LENGTH
            ):
                raise ExecutionValidationError
            return await self._repository.page(
                limit, offset, object_key=object_key, record_id=record_id
            )

        return await self._uow.execute(operation, read=True)
