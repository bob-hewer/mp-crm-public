"""One bounded proof DTO shared by table, board and calendar transports."""

from uuid import UUID

from pydantic import Field, model_validator

from mp_crm.api.auth_schemas import CommandModel
from mp_crm.presentation.payload_reuse import KnownRecord, KnownRecords


class KnownRecordRequest(CommandModel):
    id: str = Field(pattern=r"^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$")
    version: int = Field(gt=0)
    fields: list[str] = Field(max_length=4096)


class KnownRecordsRequest(CommandModel):
    policy_revision: int = Field(alias="policyRevision", ge=0)
    model_revision: str = Field(alias="modelRevision", min_length=1, max_length=128)
    payload_revision: str = Field(alias="payloadRevision", min_length=1, max_length=128)
    items: list[KnownRecordRequest] = Field(max_length=1000)

    @model_validator(mode="after")
    def distinct(self) -> "KnownRecordsRequest":
        if len({UUID(item.id) for item in self.items}) != len(self.items):
            message = "Known records must have distinct identities"
            raise ValueError(message)
        return self

    def command(self) -> KnownRecords:
        return KnownRecords(
            self.policy_revision,
            self.model_revision,
            self.payload_revision,
            tuple(
                KnownRecord(UUID(item.id), item.version, frozenset(item.fields))
                for item in self.items
            ),
        )
