"""Fill a published generated field through the normal record writer."""

from pydantic import ValidationError

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.models import JobBatchResult
from mp_crm.records.generated_field_fill import (
    GENERATED_FIELD_FILL_HANDLER,
    GeneratedFieldFillJob,
)
from mp_crm.records.writer import RecordWriter

BATCH_SIZE = 50


def _parse(payload: dict[str, object]) -> GeneratedFieldFillJob:
    try:
        return GeneratedFieldFillJob.model_validate(payload)
    except ValidationError:
        raise ExecutionValidationError from None


class GeneratedFieldFillHandler:
    key = GENERATED_FIELD_FILL_HANDLER

    def __init__(
        self, writer: RecordWriter, authorization: AdministrativeAuthorization
    ) -> None:
        self._writer = writer
        self._authorization = authorization

    def validate(self, payload: dict[str, object]) -> dict[str, object]:
        return _parse(payload).model_dump(mode="json", by_alias=True)

    async def execute(
        self, context: ExecutionContext, payload: dict[str, object]
    ) -> JobBatchResult:
        actor = context.effective_user_id
        if actor is None:
            raise ExecutionValidationError
        await self._authorization.require(actor, "settings", "update")
        job = _parse(payload)
        after = (
            (job.cursor_created_at, job.cursor_record_id)
            if job.cursor_created_at is not None and job.cursor_record_id is not None
            else None
        )
        result = await self._writer.fill_generated_field_batch(
            job.object_key,
            job.field_id,
            actor_id=actor,
            limit=BATCH_SIZE,
            after=after,
            expected_fingerprint=job.fingerprint,
        )
        cursor = result.after or after
        processed = job.processed + result.processed
        next_payload = job.model_copy(
            update={
                "cursor_created_at": cursor[0] if cursor is not None else None,
                "cursor_record_id": cursor[1] if cursor is not None else None,
                "processed": processed,
            }
        ).model_dump(mode="json", by_alias=True)
        return JobBatchResult(
            next_payload, processed, processed if result.done else None, result.done
        )
