import asyncio
import json
from dataclasses import replace
from typing import cast
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.live_records import AuthorizedLiveRecords
from mp_crm.core.execution.changes import Change
from mp_crm.core.execution.context import ExecutionContext
from mp_crm.core.presentation.live_updates import (
    LiveCommitObserver,
    LiveUpdateHub,
    live_event_types,
    record_scopes,
)


def change(event_type: str) -> Change:
    return Change(
        event_type=event_type,
        object_key="Company",
        record_id=uuid4(),
        details_json="{}",
        context=ExecutionContext(None, None, uuid4()),
    )


def test_live_observer_coalesces_record_changes() -> None:
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    observer = LiveCommitObserver(hub)

    observer.after_commit((change("record.update"), change("relation.link")))

    message = subscription.queue.get_nowait()
    assert message["type"] == "records.changed"
    assert message["sequence"] == 1
    assert subscription.queue.empty()


def test_object_interest_skips_projection_without_delivery_sequence_gaps() -> None:
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    subscription.objects = frozenset({"Task"})
    hub.publish("records.changed", {"Company": ["private-id"]}, relations={})
    assert subscription.queue.empty()
    assert subscription.sequence == 0
    hub.publish(
        "records.changed",
        {"Task": ["visible"], "Company": ["private-id"]},
        relations={},
    )
    delivered = subscription.queue.get_nowait()
    assert delivered["sequence"] == 1
    assert delivered["records"] == {"Task": ["visible"]}
    subscription.watched_objects = lambda: frozenset({"Company"})
    hub.publish("records.changed", {"Company": ["watched"]}, relations={})
    assert subscription.queue.get_nowait()["sequence"] == subscription.sequence
    hub.publish("records.changed")
    assert subscription.queue.get_nowait()["type"] == "records.changed"
    hub.publish("resync")
    assert subscription.queue.get_nowait()["type"] == "resync"


def test_configuration_publish_invalidates_metadata_and_navigation() -> None:
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    observer = LiveCommitObserver(hub)

    observer.after_commit((change("configuration.publish"),))

    metadata = subscription.queue.get_nowait()
    navigation = subscription.queue.get_nowait()
    assert metadata["type"] == "metadata.changed"
    assert navigation["type"] == "navigation.changed"
    assert cast("int", metadata["sequence"]) < cast("int", navigation["sequence"])


def test_menu_publication_only_invalidates_navigation_unless_schema_also_changed() -> (
    None
):
    menu = replace(
        change("configuration.publish"), details_json='{"navigationOnly":true}'
    )
    assert live_event_types((menu,)) == ("navigation.changed", "operations.changed")
    assert "metadata.changed" in live_event_types((menu, change("schema.publish")))
    assert "metadata.changed" in live_event_types(
        (menu, change("configuration.publish"))
    )


def test_read_observation_does_not_start_a_refresh_loop() -> None:
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    observer = LiveCommitObserver(hub)
    observer.after_commit((change("record.read"),))
    assert subscription.queue.empty()
    assert hub.sequence == 0
    observer.after_commit((change("record.read"), change("record.calculate")))
    assert subscription.queue.get_nowait()["type"] == "records.changed"
    assert subscription.queue.empty()


def test_record_scopes_include_both_relation_ends_and_exclude_reads() -> None:
    update = change("record.calculate")
    edge = change("relation.link")
    target = uuid4()
    edge = Change(
        edge.event_type,
        edge.object_key,
        edge.record_id,
        json.dumps({"targetKey": "Task", "targetId": str(target)}),
        edge.context,
    )
    assert record_scopes((update, edge, change("record.read"))) == {
        "Company": sorted([str(update.record_id), str(edge.record_id)]),
        "Task": [str(target)],
    }


def test_live_projection_hides_denied_objects_and_restricted_row_ids() -> None:
    authorization = Mock(spec=RecordAuthorization)
    full = Mock(spec=RecordDecision)
    full.scope.return_value = "all"
    full.selection.return_value.privacy = None
    own = Mock(spec=RecordDecision)
    own.scope.return_value = "own"
    authorization.resolve = AsyncMock(side_effect=[full, own, AccessDeniedError()])
    service = AuthorizedLiveRecords(authorization)
    result = asyncio.run(
        service.project(uuid4(), {"Open": ["a"], "Own": ["secret-id"], "Denied": ["b"]})
    )
    assert result == {"Open": ["a"], "Own": None}


def test_preferences_are_private_and_sequences_contiguous() -> None:
    expected_version = 7
    hub = LiveUpdateHub()
    actor = uuid4()
    owner = hub.subscribe(str(actor))
    other_owner_session = hub.subscribe(str(actor))
    stranger = hub.subscribe(str(uuid4()))
    observer = LiveCommitObserver(hub)
    observer.after_commit(
        (
            Change(
                "ui.preferences.update",
                "User",
                actor,
                '{"version":7}',
                ExecutionContext(None, None, uuid4()),
            ),
        )
    )
    for subscription in (owner, other_owner_session):
        message = subscription.queue.get_nowait()
        assert message["type"] == "preferences.changed"
        assert message["preferenceVersion"] == expected_version
        assert "actorId" not in message
        assert "values" not in message
    assert stranger.queue.get_nowait()["type"] == "operations.changed"
    observer.after_commit((change("record.update"),))
    expected_sequence = 2
    assert stranger.queue.get_nowait()["sequence"] == expected_sequence


def test_presentation_notice_exposes_only_readable_layout_resources() -> None:
    paths = [
        "objects/Company/layouts/detail.json",
        "objects/Company/layouts/create.json",
        "objects/Company/views/table-coloring",
        "objects/Secret/layouts/list.json",
        "objects/Secret/views/table-coloring",
        "navigation/main.json",
    ]
    publication = replace(
        change("configuration.publish"),
        details_json=json.dumps({"presentationResources": paths}),
    )
    assert live_event_types((publication,)) == (
        "presentation.changed",
        "operations.changed",
    )
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    LiveCommitObserver(hub).after_commit((publication,))
    frame = subscription.queue.get_nowait()
    assert frame["resources"] == sorted(paths)

    decision = Mock(spec=RecordDecision)
    decision.require.side_effect = _read_only
    authorization = Mock(spec=RecordAuthorization)
    authorization.resolve = AsyncMock(side_effect=[decision, AccessDeniedError()])
    projected = asyncio.run(
        AuthorizedLiveRecords(authorization).presentation_resources(
            uuid4(), tuple(paths)
        )
    )
    assert projected == [
        "objects/Company/layouts/detail.json",
        "objects/Company/views/table-coloring",
        "navigation/main.json",
    ]
    assert [call.args[1] for call in authorization.resolve.await_args_list] == [
        "Company",
        "Secret",
    ]


def _read_only(action: str) -> None:
    if action != "read":
        raise AccessDeniedError
