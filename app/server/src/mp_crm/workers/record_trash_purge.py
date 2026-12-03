"""One fenced retention batch through the ordinary durable worker and journal."""

from dataclasses import replace
from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, ValidationError

from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.models import HandlerKey, JobBatchResult
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.records.lifecycle import TRASH_EDGE_BATCH
from mp_crm.records.writer import RecordWriter

TRASH_PURGE_HANDLER = HandlerKey("records.trash_purge", 1)


class TrashPurgePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    object_key: str = Field(alias="objectKey", pattern=r"^[A-Z][A-Za-z0-9]{0,62}$")
    record_id: UUID = Field(alias="recordId")
    deleted_at: datetime = Field(alias="deletedAt")
    batch_limit: int = Field(alias="batchLimit", ge=1, le=TRASH_EDGE_BATCH, strict=True)
    processed: int = Field(ge=0, strict=True)


class RecordTrashPurgeHandler:
    key = TRASH_PURGE_HANDLER

    def __init__(self, writer: RecordWriter) -> None:
        self._writer = writer

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        try:
            parsed = TrashPurgePayload.model_validate(payload)
            if parsed.deleted_at.tzinfo is None:
                raise ExecutionValidationError
            return parsed.model_dump(mode="json", by_alias=True)
        except ValidationError:
            raise ExecutionValidationError from None

    def reduce_budget(self, payload: dict[str, object]) -> dict[str, object] | None:
        parsed = TrashPurgePayload.model_validate(self.validate(payload))
        if parsed.batch_limit == 1:
            return None
        return {**self.validate(payload), "batchLimit": max(1, parsed.batch_limit // 2)}

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> JobBatchResult:
        if (
            context.actor_user_id != SYSTEM_USER_ID
            or context.effective_user_id != SYSTEM_USER_ID
        ):
            raise ExecutionValidationError
        parsed = TrashPurgePayload.model_validate(self.validate(payload))
        with execution_context(replace(context, origin="maintenance")):
            progress = await self._writer.drain_expired(
                parsed.object_key,
                parsed.record_id,
                edge_limit=parsed.batch_limit,
                expected_deleted_at=parsed.deleted_at,
                operation_id=context.correlation_id,
            )
        processed = parsed.processed + progress.removed + int(progress.purged)
        # Do not recount all remaining edges at every checkpoint. The final
        # exact total is known only when the bounded drain has completed.
        total = processed if progress.done else None
        return JobBatchResult(
            {**self.validate(payload), "processed": processed},
            processed,
            total,
            progress.done,
        )
