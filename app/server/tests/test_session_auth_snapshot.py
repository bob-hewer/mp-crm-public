"""Session DTO preserves true expiry and security, independent of pointer freshness."""

import json
from dataclasses import replace
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest

from mp_crm.core.auth.models import StoredSession
from mp_crm.core.cache.session_auth_snapshot import (
    PreparedSessionAuthentication,
    SessionActivity,
    SessionSnapshotContext,
    decode_session_activity,
    decode_session_snapshot,
    encode_session_snapshot,
)
from mp_crm.records.models import RecordResult


def fixture() -> tuple[datetime, PreparedSessionAuthentication, SessionSnapshotContext]:
    now = datetime(2026, 10, 7, tzinfo=UTC)
    actor = uuid4()
    user = RecordResult(
        "User",
        actor,
        1,
        now,
        now,
        None,
        {
            "displayName": "User",
            "email": "user@example.test",
            "isSystemAdministrator": False,
            "blockedAt": None,
            "credentialVersion": 2,
            "password": "never-store",
            "customSecret": "never-store-either",
        },
    )
    session = StoredSession(
        uuid4(),
        actor,
        2,
        now,
        now,
        now + timedelta(minutes=10),
        now + timedelta(hours=1),
    )
    value = PreparedSessionAuthentication(session, user, (b"c" * 32,))
    context = SessionSnapshotContext(uuid4(), b"t" * 32)
    return now, value, context


def test_roundtrip_safe_profile_and_real_expiry_only() -> None:
    now, value, context = fixture()
    payload = encode_session_snapshot(value, context)
    assert b"never-store" not in payload
    decoded = decode_session_snapshot(payload, context, now=now + timedelta(seconds=5))
    assert decoded is not None
    assert decoded.session == value.session
    assert decoded.csrf_digests == value.csrf_digests
    assert decoded.user.values["credentialVersion"] == value.session.credential_version
    assert "password" not in decoded.user.values
    assert (
        decode_session_snapshot(
            payload, replace(context, publication_id=uuid4()), now=now
        )
        is None
    )
    assert (
        decode_session_snapshot(
            payload, replace(context, token_digest=b"x" * 32), now=now
        )
        is None
    )
    assert (
        decode_session_snapshot(payload, context, now=value.session.expires_at) is None
    )
    decoded.user.values["displayName"] = "mutated"
    fresh = decode_session_snapshot(payload, context, now=now)
    assert fresh is not None
    assert fresh.user.values["displayName"] == "User"


def test_activity_extends_only_idle_liveness_and_is_monotonic() -> None:
    now, value, context = fixture()
    touched = replace(
        value.session,
        last_seen_at=now + timedelta(minutes=5),
        idle_expires_at=now + timedelta(minutes=20),
    )
    activity = SessionActivity.from_session(touched)
    assert decode_session_activity(activity.model_dump_json().encode()) == activity
    current = decode_session_snapshot(
        encode_session_snapshot(value, context),
        context,
        now=now + timedelta(minutes=15),
        activity=activity,
    )
    assert current is not None
    assert current.session == touched
    assert activity.apply(touched) == touched
    assert SessionActivity.from_session(value.session).apply(touched) == touched
    assert (
        decode_session_snapshot(
            encode_session_snapshot(value, context),
            context,
            now=value.session.absolute_expires_at,
            activity=activity,
        )
        is None
    )
    assert (
        decode_session_snapshot(
            encode_session_snapshot(value, context),
            context,
            now=now,
            activity=activity.model_copy(update={"session_id": uuid4()}),
        )
        is None
    )


@pytest.mark.parametrize("change", ["revoke", "block", "delete", "credential"])
def test_activity_never_overrides_authoritative_security(change: str) -> None:
    now, value, context = fixture()
    activity = SessionActivity.from_session(
        replace(
            value.session,
            last_seen_at=now + timedelta(minutes=5),
            idle_expires_at=now + timedelta(minutes=20),
        )
    )
    data = json.loads(encode_session_snapshot(value, context))
    if change == "revoke":
        data["session"]["revoked_at"] = now.isoformat()
    elif change == "block":
        data["user"]["values"]["blockedAt"] = now.isoformat()
    elif change == "delete":
        data["user"]["deleted_at"] = now.isoformat()
    else:
        data["user"]["values"]["credentialVersion"] += 1
    assert (
        decode_session_snapshot(
            json.dumps(data).encode(), context, now=now, activity=activity
        )
        is None
    )


@pytest.mark.parametrize(
    "change",
    [
        "revoke",
        "delete",
        "block",
        "credential",
        "idle",
        "absolute",
        "naive",
        "extra",
        "csrf",
        "version",
    ],
)
def test_invalid_or_inactive_snapshot_is_not_authority(change: str) -> None:  # noqa: C901
    now, value, context = fixture()
    data = json.loads(encode_session_snapshot(value, context))
    if change == "revoke":
        data["session"]["revoked_at"] = now.isoformat()
    elif change == "delete":
        data["user"]["deleted_at"] = now.isoformat()
    elif change == "block":
        data["user"]["values"]["blockedAt"] = now.isoformat()
    elif change == "credential":
        data["session"]["credential_version"] += 1
    elif change == "idle":
        data["session"]["idle_expires_at"] = now.isoformat()
    elif change == "absolute":
        data["session"]["absolute_expires_at"] = now.isoformat()
    elif change == "naive":
        data["session"]["created_at"] = "2026-10-07T00:00:00"
    elif change == "extra":
        data["session"]["password"] = "no"  # noqa: S105 - malformed payload fixture
    elif change == "csrf":
        data["csrf"] = ["invalid"]
    elif change == "version":
        data["format_version"] = True
    assert decode_session_snapshot(json.dumps(data).encode(), context, now=now) is None
