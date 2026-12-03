"""Publish a trusted domain occurrence in the caller's durable transaction."""

import re
from uuid import UUID

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_text, is_uuid
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.execution.models import HandlerKey


class DomainEvents:
    def __init__(self, uow: IUnitOfWork, recorder: IChangeRecorder) -> None:
        self._uow = uow
        self._recorder = recorder

    async def publish(
        self,
        event_type: str,
        object_key: str,
        record_id: UUID | None,
        details: dict[str, object],
    ) -> None:
        HandlerKey(event_type, 1).validate()
        if (
            not is_text(object_key)
            or re.fullmatch(r"[A-Z][A-Za-z0-9]{0,62}", object_key) is None
        ):
            raise ExecutionValidationError
        if record_id is not None and not is_uuid(record_id):
            raise ExecutionValidationError

        async def operation() -> None:
            self._recorder.action(event_type, object_key, record_id, details)

        await self._uow.execute(operation)
