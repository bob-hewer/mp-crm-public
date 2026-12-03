"""Versioned replay keys retain an expiry proof after stored results are deleted."""

import re
from datetime import UTC, datetime, timedelta

from mp_crm.records.errors import IdempotencyKeyExpiredError, fail_value

REPLAY_RETENTION = timedelta(days=7)
MAX_KEY_CLOCK_SKEW = timedelta(minutes=5)
_VERSIONED = re.compile(r"v1\.([0-9]{1,12})\.[a-f0-9]{32}\Z")


def replay_deadline(key: str, now: datetime) -> datetime | None:
    """None denotes legacy opaque keys, which can only replay an existing row."""
    match = _VERSIONED.fullmatch(key)
    if match is None:
        if key.startswith("v1."):
            fail_value("Idempotency-Key has an invalid versioned format")
        return None
    try:
        issued = datetime.fromtimestamp(int(match[1]), UTC)
    except (OverflowError, OSError, ValueError):
        fail_value("Idempotency-Key timestamp is invalid")
    if issued > now + MAX_KEY_CLOCK_SKEW:
        fail_value("Idempotency-Key timestamp is too far in the future")
    expiry = issued + REPLAY_RETENTION
    if expiry <= now:
        raise IdempotencyKeyExpiredError
    return expiry
