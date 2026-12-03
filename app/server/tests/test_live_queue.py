"""Coalescing never mutates delivered frames or loses reconciliation boundaries."""

from mp_crm.core.presentation.live_updates import LiveUpdateHub
from tests.value_assertions import integer_value


def test_pending_records_merge_with_contiguous_delivery_sequences() -> None:
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    hub.publish("records.changed", {"Task": ["a"]}, relations={})
    hub.publish("records.changed", {"Task": ["b", "a"]}, relations={"Other": ["c"]})
    assert subscription.queue.qsize() == 1
    first = subscription.queue.get_nowait()
    assert first["records"] == {"Task": ["a", "b"]}
    assert first["relations"] == {"Other": ["c"]}
    assert first["sequence"] == 1
    hub.publish("records.changed", {"Task": ["d"]}, relations={})
    second = subscription.queue.get_nowait()
    assert second["sequence"] == integer_value(first["sequence"]) + 1
    assert first["records"] == {"Task": ["a", "b"]}


def test_coarse_scopes_and_control_events_are_preserved() -> None:
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    hub.publish("records.changed", {"Task": ["a"]}, relations={})
    hub.publish("records.changed", {"Task": None})
    hub.publish("resync")
    hub.publish("records.changed", {"Task": ["b"]}, relations={})
    first = subscription.queue.get_nowait()
    assert first["records"] == {"Task": None}
    assert "relations" not in first
    assert subscription.queue.get_nowait()["type"] == "resync"
    assert subscription.queue.get_nowait()["records"] == {"Task": ["b"]}


def test_overflow_still_forces_resync_and_large_merges_are_bounded() -> None:
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    for _ in range(subscription.queue.maxsize + 1):
        hub.publish("metadata.changed")
    assert subscription.queue.qsize() == 1
    assert subscription.queue.get_nowait()["type"] == "resync"
    for index in range(1100):
        hub.publish("records.changed", {"Task": [str(index)]}, relations={})
    assert subscription.queue.qsize() == 1
    assert "records" not in subscription.queue.get_nowait()
