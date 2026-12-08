"""Trusted resumable field action; authority is rechecked for every batch."""

import re
from uuid import UUID

from mp_crm.calculations.rebuild import ICalculationRebuild
from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.models import HandlerKey, JobBatchResult


class CalculationRebuildHandler:
    def __init__(
        self, rebuild: ICalculationRebuild, authorization: AdministrativeAuthorization
    ) -> None:
        self._rebuild = rebuild
        self._authorization = authorization

    @property
    def key(self) -> HandlerKey:
        return HandlerKey("calculations.rebuild", 1)

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        rename_fence = {"fieldIdentity", "templateRevision"}
        if rename_fence & payload.keys():
            self._validate_transition(payload)
        if set(payload) - {"total"} - rename_fence != {
            "objectKey",
            "fieldKey",
            "revision",
            "cursor",
            "processed",
            "force",
        }:
            raise ExecutionValidationError
        if any(
            not isinstance(payload[key], str) or not payload[key]
            for key in ("objectKey", "fieldKey", "revision")
        ):
            raise ExecutionValidationError
        if type(payload["processed"]) is not int or payload["processed"] < 0:
            raise ExecutionValidationError
        if type(payload["force"]) is not bool:
            raise ExecutionValidationError
        if "total" in payload and (
            type(payload["total"]) is not int or payload["total"] < 0
        ):
            raise ExecutionValidationError
        return payload

    @staticmethod
    def _validate_transition(payload: dict[str, object]) -> None:
        field, revision = payload.get("fieldIdentity"), payload.get("templateRevision")
        if (
            not isinstance(field, str)
            or not isinstance(revision, str)
            or not re.fullmatch(r"[a-f0-9]{64}", revision)
            or payload.get("force") is not True
        ):
            raise ExecutionValidationError
        try:
            UUID(field)
        except ValueError as error:
            raise ExecutionValidationError from error

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> JobBatchResult:
        if context.effective_user_id is None:
            raise ExecutionValidationError
        if payload["force"] is True:
            await self._authorization.require(
                context.effective_user_id, "settings", "update"
            )
        return await self._rebuild.batch(payload)
