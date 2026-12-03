"""Version 1 of a real worker operation, through the same authorized record command."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, cast
from uuid import UUID

from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.json_codec import canonical_json, json_object
from mp_crm.core.execution.models import HandlerKey

if TYPE_CHECKING:
    from mp_crm.core.access.record_commands import AuthorizedRecordCommands
    from mp_crm.core.execution.context import ExecutionContext


class RecordUpdateHandler:
    key = HandlerKey("records.update", 1)

    def __init__(self, commands: AuthorizedRecordCommands) -> None:
        self._commands = commands

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        if set(payload) != {
            "objectKey",
            "recordId",
            "expectedVersion",
            "modelRevision",
            "values",
        }:
            raise ExecutionValidationError
        object_key, raw_id, version, model_revision, values = (
            payload[key]
            for key in (
                "objectKey",
                "recordId",
                "expectedVersion",
                "modelRevision",
                "values",
            )
        )
        if not isinstance(object_key, str) or not re.fullmatch(
            r"[A-Z][A-Za-z0-9]{0,62}", object_key
        ):
            raise ExecutionValidationError
        if (
            not isinstance(raw_id, str)
            or type(version) is not int
            or version < 1
            or not isinstance(model_revision, str)
            or re.fullmatch(r"[a-f0-9]{64}", model_revision) is None
            or not isinstance(values, dict)
        ):
            raise ExecutionValidationError
        try:
            UUID(raw_id)
        except ValueError:
            raise ExecutionValidationError from None
        return json_object(canonical_json(payload))

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> None:
        context.validate(job=True)
        user_id = context.effective_user_id
        if user_id is None:
            raise ExecutionValidationError
        valid = self.validate(payload)
        await self._commands.update(
            user_id,
            str(valid["objectKey"]),
            UUID(str(valid["recordId"])),
            RecordPatch(
                cast("int", valid["expectedVersion"]),
                str(valid["modelRevision"]),
                cast("dict[str, object]", valid["values"]),
            ),
        )
