"""Publish an authorized, versioned job for a saved generated field."""

from dataclasses import replace
from typing import Self
from uuid import UUID

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    StrictInt,
    model_validator,
)

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.execution.context import (
    actor_context,
    current_context,
    execution_context,
)
from mp_crm.core.execution.durable_jobs import DurableJobs
from mp_crm.core.execution.errors import ExecutionValidationError
from mp_crm.core.execution.models import EnqueueResult, HandlerKey, JobRequest
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.generated_values import generated_field_fingerprint
from mp_crm.records.registry import Registry

GENERATED_FIELD_FILL_HANDLER = HandlerKey("records.fill-generated-field", 1)


class GeneratedFieldFillJob(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True, frozen=True)

    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    field_id: UUID = Field(alias="fieldId")
    fingerprint: str = Field(pattern=r"^[a-f0-9]{64}$")
    cursor_created_at: AwareDatetime | None = Field(
        default=None, alias="cursorCreatedAt"
    )
    cursor_record_id: UUID | None = Field(default=None, alias="cursorRecordId")
    processed: StrictInt = Field(default=0, ge=0)

    @model_validator(mode="after")
    def validate_cursor(self) -> Self:
        if (self.cursor_created_at is None) != (self.cursor_record_id is None):
            message = "A fill cursor needs both creation time and record ID"
            raise ValueError(message)
        return self


class GeneratedFieldFillActions:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        authorization: AdministrativeAuthorization,
        jobs: DurableJobs,
        registry: Registry,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._jobs = jobs
        self._registry = registry

    async def enqueue(
        self,
        actor_id: UUID,
        object_key: str,
        field_key: str,
        *,
        idempotency_key: str,
    ) -> EnqueueResult:
        async def operation() -> EnqueueResult:
            await self._authorization.require(actor_id, "settings", "update")
            definition = await self._registry.get(self._uow.session, object_key)
            field = next(
                (item for item in definition.fields if item.key == field_key), None
            )
            if (
                definition.persistence != "physical"
                or field is None
                or field.archived
                or field.type not in {"uuid", "auto_number"}
            ):
                message = "Select a published generated field"
                raise ExecutionValidationError(message)
            payload = GeneratedFieldFillJob(
                objectKey=object_key,
                fieldId=field.id,
                fingerprint=generated_field_fingerprint(field),
            )
            with actor_context(actor_id):
                context = replace(current_context(), suppress_automation=True)
                with execution_context(context):
                    return await self._jobs.enqueue(
                        JobRequest(
                            GENERATED_FIELD_FILL_HANDLER,
                            payload.model_dump(mode="json", by_alias=True),
                            context,
                            idempotency_key=idempotency_key,
                        )
                    )

        return await self._uow.execute(operation)
