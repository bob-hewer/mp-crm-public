"""Membership invalidation is explicit, authorized, and conservative when unknown."""

import asyncio
import json
import os
from collections.abc import Awaitable, Callable
from typing import cast
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest
from fastapi import WebSocket
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from mp_crm.api.field_editing_live import FieldEditingLive
from mp_crm.api.live_routes import stream_live_updates
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.live_records import AuthorizedLiveRecords
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.execution.changes import Change
from mp_crm.core.presentation.live_updates import (
    LiveCommitObserver,
    LiveUpdateHub,
    relation_scopes,
)
from mp_crm.orm.live_updates import listen_changes, notify_changes, notify_records
from mp_crm.presentation.table_queries import TableQueries
from tests.test_live_updates import change


def edge_change() -> Change:
    edge = change("relation.link")
    return Change(
        edge.event_type,
        edge.object_key,
        edge.record_id,
        json.dumps({"targetKey": "Task", "targetId": str(uuid4())}),
        edge.context,
    )


def test_scalar_buffer_proves_no_membership_changes_and_edges_cover_both_ends() -> None:
    assert relation_scopes((change("record.update"), change("record.calculate"))) == {}
    edge = edge_change()
    target = cast("dict[str, str]", json.loads(edge.details_json))
    expected = {"Company": [str(edge.record_id)], "Task": [target["targetId"]]}
    assert relation_scopes((change("record.update"), edge)) == expected
    assert relation_scopes((change("relation.link"),)) is None
    hub = LiveUpdateHub()
    subscription = hub.subscribe()
    LiveCommitObserver(hub).after_commit((edge,))
    assert subscription.queue.get_nowait()["relations"] == expected


@pytest.mark.parametrize("event", ["record.archive", "record.restore", "record.delete"])
def test_lifecycle_keeps_related_visibility_invalidation(event: str) -> None:
    entry = change(event)
    assert relation_scopes((entry,)) == {"Company": [str(entry.record_id)]}


def test_both_scope_maps_receive_acl_projection_and_empty_map_survives() -> None:
    async def scenario() -> None:
        fields = Mock(spec=FieldEditingLive)

        async def passthrough(
            _actor: UUID, update: dict[str, object]
        ) -> dict[str, object]:
            return update

        fields.project_for_actor = AsyncMock(side_effect=passthrough)
        actor = uuid4()
        sessions = Mock(spec=SessionAccess)

        async def execute(
            _token: object,
            operation: Callable[[UUID], Awaitable[dict[str, object]]],
            *,
            read: bool,
        ) -> dict[str, object]:
            assert read
            return await operation(actor)

        sessions.execute_actor = AsyncMock(side_effect=execute)
        authorization = Mock(spec=RecordAuthorization)
        own = Mock(spec=RecordDecision)
        own.scope.return_value = "own"
        authorization.resolve = AsyncMock(
            side_effect=[own, AccessDeniedError(), own, AccessDeniedError()]
        )
        records = AuthorizedLiveRecords(authorization)
        update: dict[str, object] = {
            "type": "records.changed",
            "records": {"Own": ["private"], "Denied": ["private"]},
            "relations": {"Own": ["private"], "Denied": ["private"]},
        }

        async def project(update: dict[str, object]) -> dict[str, object]:
            incoming: asyncio.Queue[dict[str, object]] = asyncio.Queue()
            sent: asyncio.Queue[dict[str, object]] = asyncio.Queue()
            socket = Mock(spec=WebSocket)
            socket.receive = AsyncMock(side_effect=incoming.get)
            socket.send_json = AsyncMock(side_effect=sent.put)
            subscription = LiveUpdateHub().subscribe()
            subscription.queue.put_nowait(update)
            task = asyncio.create_task(
                stream_live_updates(
                    socket,
                    sessions,
                    "session",
                    fields,
                    records,
                    subscription,
                    Mock(spec=TableQueries),
                )
            )
            try:
                await asyncio.wait_for(sent.get(), 1)  # connection acknowledgement
                result = await asyncio.wait_for(sent.get(), 1)
                incoming.put_nowait({"type": "websocket.disconnect"})
                await asyncio.wait_for(task, 1)
                return result
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

        result = await project(update)
        assert result["records"] == {"Own": None}
        assert result["relations"] == {"Own": None}
        empty = await project({"type": "records.changed", "relations": {}})
        assert empty["relations"] == {}
        assert "records" not in empty
        unknown = await project({"type": "records.changed"})
        assert "relations" not in unknown

    asyncio.run(scenario())


@pytest.mark.integration
def test_transactional_notify_keeps_empty_unknown_and_overflow_distinct() -> None:
    url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires disposable PostgreSQL")

    async def scenario() -> None:
        assert url is not None
        engine = create_async_engine(url)
        hub = LiveUpdateHub()
        subscription = hub.subscribe()
        listener = asyncio.create_task(listen_changes(url, hub))
        try:
            await asyncio.wait_for(subscription.queue.get(), 5)
            async with engine.begin() as connection:
                await notify_changes(connection, (change("record.update"),))
            scalar = await asyncio.wait_for(subscription.queue.get(), 5)
            assert scalar["relations"] == {}
            edge = edge_change()
            async with engine.begin() as connection:
                await notify_changes(connection, (edge,))
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "relations"
            ] == relation_scopes((edge,))
            # Raw/derived callers do not claim knowledge about edge mutations.
            async with AsyncSession(engine) as session, session.begin():
                await notify_records(session, {"Company": ["record"]})
            assert "relations" not in await asyncio.wait_for(
                subscription.queue.get(), 5
            )
            many = tuple(edge_change() for _ in range(100))
            async with engine.begin() as connection:
                await notify_changes(connection, many)
            overflow = await asyncio.wait_for(subscription.queue.get(), 5)
            assert "records" not in overflow
            assert "relations" not in overflow
        finally:
            listener.cancel()
            await asyncio.gather(listener, return_exceptions=True)
            await engine.dispose()

    asyncio.run(scenario())
