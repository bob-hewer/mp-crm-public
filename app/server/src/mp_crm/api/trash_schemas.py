"""Trash responses use the common ACL-projected record envelope and fixed policy."""

from typing import Self

from pydantic import BaseModel, Field

from mp_crm.api.auth_schemas import CommandModel, RecordResponse
from mp_crm.core.access.models import RecordPage
from mp_crm.records.lifecycle import TRASH_RETENTION
from mp_crm.records.models import RecordResult
from mp_crm.records.serialization import record_payload


class EmptyTrashRequest(CommandModel):
    model_revision: str = Field(alias="modelRevision", pattern=r"^[a-f0-9]{64}$")


class TrashPurgeResponse(BaseModel):
    purged: int


class TrashRecordResponse(RecordResponse):
    purge_at: str = Field(alias="purgeAt")

    @classmethod
    def from_record(cls, record: RecordResult) -> Self:
        if record.deleted_at is None:
            message = "Trash response requires a trashed record"
            raise ValueError(message)
        return cls.model_validate(
            {
                **record_payload(record),
                "purgeAt": (record.deleted_at + TRASH_RETENTION).isoformat(),
            }
        )


class TrashPageResponse(BaseModel):
    items: list[TrashRecordResponse]
    total: int
    policy_revision: int = Field(alias="policyRevision")

    @classmethod
    def from_page(cls, page: RecordPage) -> Self:
        return cls.model_validate(
            {
                "items": [TrashRecordResponse.from_record(item) for item in page.items],
                "total": page.total,
                "policyRevision": page.policy_revision,
            }
        )
