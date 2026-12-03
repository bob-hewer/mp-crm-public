"""API identity commands and public key metadata; digests never enter responses."""

from datetime import datetime
from typing import Annotated, Self
from uuid import UUID

from pydantic import BaseModel, Field

from mp_crm.api.auth_schemas import CommandModel, RecordResponse
from mp_crm.core.identity.virtual_identity_models import (
    IntegrationGrant,
    IntegrationIdentity,
)


class CreateIntegrationRequest(CommandModel):
    display_name: str = Field(alias="displayName", min_length=1, max_length=200)
    role_ids: list[Annotated[UUID, Field(strict=False)]] = Field(
        default_factory=list[UUID], alias="roleIds", max_length=100
    )
    group_ids: list[Annotated[UUID, Field(strict=False)]] = Field(
        default_factory=list[UUID], alias="groupIds", max_length=1
    )


class UpdateIntegrationRequest(CreateIntegrationRequest):
    expected_version: int = Field(alias="expectedVersion", gt=0)


class ApiKeyResponse(BaseModel):
    prefix: str
    created_at: datetime = Field(alias="createdAt")
    revoked_at: datetime | None = Field(alias="revokedAt")


class IntegrationResponse(BaseModel):
    user: RecordResponse
    key: ApiKeyResponse | None
    role_ids: list[UUID] = Field(alias="roleIds")
    group_ids: list[UUID] = Field(alias="groupIds")

    @classmethod
    def from_identity(cls, identity: IntegrationIdentity) -> Self:
        key = identity.key
        return cls(
            user=RecordResponse.from_record(identity.user),
            key=ApiKeyResponse(
                prefix=key.prefix, createdAt=key.created_at, revokedAt=key.revoked_at
            )
            if key is not None
            else None,
            roleIds=list(identity.role_ids),
            groupIds=list(identity.group_ids),
        )


class IntegrationGrantResponse(IntegrationResponse):
    token: str

    @classmethod
    def from_grant(cls, grant: IntegrationGrant) -> Self:
        return cls.model_validate(
            {
                **IntegrationResponse.from_identity(grant.identity).model_dump(
                    by_alias=True
                ),
                "token": grant.token,
            }
        )
