"""Session-authentication DTO; freshness is supplied by publication owner.

No token, password, executable object, SQL fallback or cache activation lives here.
"""

from __future__ import annotations

from dataclasses import asdict, dataclass, replace
from datetime import datetime  # noqa: TC003 - runtime schema
from typing import Annotated, Literal, cast
from uuid import UUID

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    field_validator,
)

from mp_crm.core.auth.models import StoredSession
from mp_crm.core.cache.key import CacheKey
from mp_crm.core.identity.user_state import (
    blocked_at,
    credential_version,
    is_administrator,
)
from mp_crm.fields.image import image_value
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.models import (
    AppliedPublicationStamp,
    FieldDefinition,
    RecordResult,
    ScalarValue,
)

_MAX_BYTES = 262_144
_MAX_ACTIVITY_BYTES = 1024


class SessionActivity(BaseModel):
    """Liveness only; account, credential and revocation state remain authoritative."""

    model_config = ConfigDict(extra="forbid", frozen=True)
    session_id: UUID
    last_seen_at: AwareDatetime
    idle_expires_at: AwareDatetime
    absolute_expires_at: AwareDatetime

    @classmethod
    def from_session(cls, session: StoredSession) -> SessionActivity:
        return cls(
            session_id=session.id,
            last_seen_at=session.last_seen_at,
            idle_expires_at=session.idle_expires_at,
            absolute_expires_at=session.absolute_expires_at,
        )

    def apply(self, session: StoredSession) -> StoredSession:
        if (
            self.session_id != session.id
            or self.absolute_expires_at != session.absolute_expires_at
            or not session.created_at
            <= self.last_seen_at
            <= session.absolute_expires_at
        ):
            raise ValueError
        return replace(
            session,
            last_seen_at=max(session.last_seen_at, self.last_seen_at),
            idle_expires_at=min(
                session.absolute_expires_at,
                max(session.idle_expires_at, self.idle_expires_at),
            ),
        )


def decode_session_activity(payload: bytes | None) -> SessionActivity | None:
    if payload is None or len(payload) > _MAX_ACTIVITY_BYTES:
        return None
    try:
        return SessionActivity.model_validate_json(payload)
    except (ValidationError, ValueError):
        return None


_MAX_CSRF = 32
_DIGEST_BYTES = 32
_IMAGE_VALIDATION = FieldDefinition(
    UUID(int=0), "recordImage", "image", required=False, has_default=False, default=None
)


@dataclass(frozen=True, slots=True)
class SessionSnapshotContext:
    publication_id: UUID
    token_digest: bytes

    def __post_init__(self) -> None:
        if len(self.token_digest) != _DIGEST_BYTES:
            message = "Session cache requires a SHA256 token digest"
            raise ValueError(message)


@dataclass(frozen=True, slots=True)
class PreparedSessionAuthentication:
    session: StoredSession
    user: RecordResult
    csrf_digests: tuple[bytes, ...]
    metadata_stamp: AppliedPublicationStamp | None = None
    policy_revision: int | None = None
    access_schema_revision: int | None = None


class _SafeProfileValues(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    displayName: str | None = None  # noqa: N815 - exact metadata key
    email: str | None = None
    username: str | None = None
    isSystemAdministrator: bool  # noqa: N815 - exact metadata key
    blockedAt: AwareDatetime | None  # noqa: N815 - exact metadata key
    credentialVersion: Annotated[int, Field(gt=0)]  # noqa: N815
    recordImage: dict[str, object] | None = None  # noqa: N815

    @field_validator("recordImage")
    @classmethod
    def image_shape(cls, value: dict[str, object] | None) -> dict[str, object] | None:
        if value is None:
            return None
        try:
            return image_value(_IMAGE_VALIDATION, value)
        except ValueValidationError as error:
            message = "Invalid safe profile image"
            raise ValueError(message) from error


class _Profile(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    id: UUID
    version: Annotated[int, Field(gt=0)]
    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None
    values: _SafeProfileValues
    model_revision: str
    created_by: UUID | None
    updated_by: UUID | None


class _SessionWire(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    id: UUID
    user_id: UUID
    credential_version: Annotated[int, Field(gt=0)]
    created_at: AwareDatetime
    last_seen_at: AwareDatetime
    idle_expires_at: AwareDatetime
    absolute_expires_at: AwareDatetime
    revoked_at: AwareDatetime | None
    remember_me: bool


class _Authority(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    generation: Annotated[int, Field(gt=0)]
    source_revision: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    identity_revision: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    policy_revision: Annotated[int, Field(gt=0)]
    access_schema_revision: Annotated[int, Field(gt=0)]


class _Envelope(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, strict=True)
    format_version: Literal[1]
    authority: _Authority | None = None
    publication_id: UUID
    token_digest: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
    session: _SessionWire
    user: _Profile
    csrf: Annotated[
        tuple[Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")], ...],
        Field(max_length=_MAX_CSRF),
    ]

    @field_validator("format_version", mode="before")
    @classmethod
    def strict_version(cls, value: object) -> object:
        if type(value) is not int:
            message = "Snapshot version must be an integer"
            raise ValueError(message)
        return value


def session_snapshot_key(context: SessionSnapshotContext) -> CacheKey:
    return CacheKey(
        "session-authentication",
        context.token_digest.hex(),
        str(context.publication_id),
    )


def encode_session_snapshot(
    value: PreparedSessionAuthentication, context: SessionSnapshotContext
) -> bytes:
    user = value.user
    if (
        user.object_key != "User"
        or user.id != value.session.user_id
        or user.reference_label is not None
        or not user.reference_readable
        or user.administrative_permissions
        or user.reference_presentation is not None
        or user.relation_previews is not None
        or user.pending_calculations
        or len(set(value.csrf_digests)) != len(value.csrf_digests)
        or any(len(item) != _DIGEST_BYTES for item in value.csrf_digests)
    ):
        message = (
            "Session snapshots require a raw matching User profile and distinct digests"
        )
        raise ValueError(message)
    # Validate security-field shapes; never derive authority from display fields.
    blocked_at(user)
    credential_version(user)
    is_administrator(user)
    profile = _Profile(
        id=user.id,
        version=user.version,
        created_at=user.created_at,
        updated_at=user.updated_at,
        deleted_at=user.deleted_at,
        values=_SafeProfileValues.model_validate(
            {
                key: value
                for key, value in user.values.items()
                if key in _SafeProfileValues.model_fields
            }
        ),
        model_revision=user.model_revision,
        created_by=user.created_by,
        updated_by=user.updated_by,
    )
    authority = None
    if value.metadata_stamp is not None:
        if value.policy_revision is None or value.access_schema_revision is None:
            message = "Prepared session authority must be complete"
            raise ValueError(message)
        authority = _Authority(
            generation=value.metadata_stamp.generation,
            source_revision=value.metadata_stamp.source_revision,
            identity_revision=value.metadata_stamp.identity_revision,
            policy_revision=value.policy_revision,
            access_schema_revision=value.access_schema_revision,
        )
    payload = (
        _Envelope(
            authority=authority,
            format_version=1,
            publication_id=context.publication_id,
            token_digest=context.token_digest.hex(),
            session=_SessionWire.model_validate(asdict(value.session)),
            user=profile,
            csrf=tuple(sorted(item.hex() for item in value.csrf_digests)),
        )
        .model_dump_json()
        .encode()
    )
    if len(payload) > _MAX_BYTES:
        message = "Session snapshot exceeds its bounded payload size"
        raise ValueError(message)
    return payload


def decode_session_snapshot(
    payload: bytes | None,
    context: SessionSnapshotContext,
    *,
    now: datetime,
    activity: SessionActivity | None = None,
) -> PreparedSessionAuthentication | None:
    if payload is None or len(payload) > _MAX_BYTES or now.tzinfo is None:
        return None
    try:
        wire = _Envelope.model_validate_json(payload)
        if (
            wire.publication_id != context.publication_id
            or wire.token_digest != context.token_digest.hex()
            or len(set(wire.csrf)) != len(wire.csrf)
        ):
            return None
        session = StoredSession(**wire.session.model_dump())
        if activity is not None:
            session = activity.apply(session)
        profile = wire.user
        values = profile.values.model_dump(mode="python", exclude_unset=True)
        user = RecordResult(
            "User",
            profile.id,
            profile.version,
            profile.created_at,
            profile.updated_at,
            profile.deleted_at,
            cast("dict[str, ScalarValue]", values),
            model_revision=profile.model_revision,
            created_by=profile.created_by,
            updated_by=profile.updated_by,
        )
        if (
            session.user_id != user.id
            or session.revoked_at is not None
            or session.expires_at <= now
            or user.deleted_at is not None
            or blocked_at(user) is not None
            or credential_version(user) != session.credential_version
        ):
            return None
        is_administrator(user)
        authority = wire.authority
        return PreparedSessionAuthentication(
            session,
            user,
            tuple(bytes.fromhex(item) for item in wire.csrf),
            None
            if authority is None
            else AppliedPublicationStamp(
                authority.generation,
                authority.source_revision,
                authority.identity_revision,
            ),
            None if authority is None else authority.policy_revision,
            None if authority is None else authority.access_schema_revision,
        )
    except (ValidationError, ValueError, TypeError, OverflowError, RecursionError):
        return None
