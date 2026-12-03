"""Receipt proof never expands when deliveries merge or requests span commits."""

from uuid import uuid4

from mp_crm.core.execution.live_receipts import (
    collect_live_receipts,
    committed_live_receipt,
    response_live_receipt,
)
from mp_crm.core.presentation.live_updates import LiveUpdateHub, parse_commit_ids


def test_only_one_successful_commit_is_unambiguous_http_proof() -> None:
    first, second = str(uuid4()), str(uuid4())
    with collect_live_receipts():
        assert response_live_receipt() is None
        committed_live_receipt(first)
        committed_live_receipt(first)
        assert response_live_receipt() == first
        committed_live_receipt(second)
        assert response_live_receipt() is None
    assert response_live_receipt() is None


def test_same_commit_scope_union_keeps_proof_but_mixed_commits_drop_it() -> None:
    first, second = str(uuid4()), str(uuid4())
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    hub.publish("records.changed", {"Task": ["a"]}, relations={}, commit_ids=[first])
    hub.publish("records.changed", {"Other": ["b"]}, relations={}, commit_ids=[first])
    assert subscription.queue.get_nowait()["commitIds"] == [first]
    hub.publish("records.changed", {"Task": ["a"]}, relations={}, commit_ids=[first])
    hub.publish("records.changed", {"Other": ["b"]}, relations={}, commit_ids=[second])
    frame = subscription.queue.get_nowait()
    assert "commitIds" not in frame
    assert frame["records"] == {"Task": ["a"], "Other": ["b"]}


def test_invalid_or_multiple_ids_are_not_proof_and_overflow_explains_resync() -> None:
    assert parse_commit_ids([str(uuid4()), str(uuid4())]) is None
    assert parse_commit_ids(["correlation"]) is None
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    for _ in range(subscription.queue.maxsize + 1):
        hub.publish("metadata.changed")
    frame = subscription.queue.get_nowait()
    assert frame["reason"] == "queue-overflow"
    assert "commitIds" not in frame
