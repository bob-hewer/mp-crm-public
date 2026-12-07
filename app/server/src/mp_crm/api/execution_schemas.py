"Strict operator input; actor, principal, handler path and lease never come from JSON."

from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, StrictBool, StrictInt


class CalculationRebuildRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    field_key: str = Field(alias="fieldKey", min_length=1, max_length=63)
    run_automations: StrictBool = Field(alias="runAutomations")
    idempotency_key: str = Field(alias="idempotencyKey", min_length=1, max_length=128)


class GeneratedFieldFillRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)

    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    field_key: str = Field(alias="fieldKey", min_length=1, max_length=63)
    idempotency_key: str = Field(alias="idempotencyKey", min_length=1, max_length=128)


class RecordUpdateJobRequest(BaseModel):
    model_config = ConfigDict(
        extra="forbid", hide_input_in_errors=True, populate_by_name=False
    )
    object_key: str = Field(alias="objectKey", min_length=1, max_length=63)
    record_id: UUID = Field(alias="recordId")
    expected_version: StrictInt = Field(alias="expectedVersion", ge=1)
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")
    values: dict[str, object]
    idempotency_key: str | None = Field(
        default=None, alias="idempotencyKey", min_length=1, max_length=128
    )
    run_at: AwareDatetime | None = Field(default=None, alias="runAt")

    def job_payload(self) -> dict[str, object]:
        return {
            "objectKey": self.object_key,
            "recordId": str(self.record_id),
            "expectedVersion": self.expected_version,
            "modelRevision": self.model_revision,
            "values": self.values,
        }


class CancelJobRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", hide_input_in_errors=True)
    expected_version: StrictInt = Field(alias="expectedVersion", ge=1)


class AuditQueryParameters(BaseModel):
    limit: int = 50
    offset: int = 0
    object_key: str | None = None
    record_id: UUID | None = None
