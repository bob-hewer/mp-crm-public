"""Interpret only the security semantics needed by account commands."""

from datetime import datetime

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.records.models import RecordResult

USER_ENTITY_KEY = "User"


def account_type(record: RecordResult) -> str:
    # Existing profiles without the additive field remain human identities.
    value = record.values.get("accountType", "human")
    if not isinstance(value, str) or value not in {"human", "system", "integration"}:
        message = "User account type metadata is incompatible"
        raise IdentitySchemaError(message)
    return value


def account_email(record: RecordResult) -> str:
    value = record.values.get("email")
    if record.object_key != USER_ENTITY_KEY or not isinstance(value, str):
        message = "User email metadata is missing or incompatible"
        raise IdentitySchemaError(message)
    return value


def is_administrator(record: RecordResult) -> bool:
    value = record.values.get("isSystemAdministrator")
    if record.object_key != USER_ENTITY_KEY or not isinstance(value, bool):
        message = "User administrator metadata is missing or incompatible"
        raise IdentitySchemaError(message)
    return value


def blocked_at(record: RecordResult) -> datetime | None:
    return validate_blocked_at(
        record.values.get("blockedAt"),
        present=record.object_key == USER_ENTITY_KEY and "blockedAt" in record.values,
    )


def validate_blocked_at(value: object, *, present: bool = True) -> datetime | None:
    if not present:
        message = "User blocking metadata is missing"
        raise IdentitySchemaError(message)
    if value is not None and not isinstance(value, datetime):
        message = "User blocking metadata is incompatible"
        raise IdentitySchemaError(message)
    return value


def credential_version(record: RecordResult) -> int:
    return validate_credential_version(record.values.get("credentialVersion"))


def validate_credential_version(value: object) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        message = "User credential version metadata is incompatible"
        raise IdentitySchemaError(message)
    return value
