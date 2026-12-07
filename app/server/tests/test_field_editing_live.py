"""Bounded authenticated field projection and websocket error transport."""

import asyncio
import json
from collections.abc import Awaitable, Callable
from typing import cast
from unittest.mock import AsyncMock, Mock
from uuid import uuid4

import pytest
from fastapi import FastAPI, WebSocket
from fastapi.testclient import TestClient
from sqlalchemy.exc import SQLAlchemyError
from starlette.websockets import WebSocketDisconnect

from mp_crm.api.error_handlers import install_error_handlers
from mp_crm.api.field_editing_live import FieldEditingLive, compact_field_records
from mp_crm.api.live_routes import stream_live_updates
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.live_records import AuthorizedLiveRecords
from mp_crm.core.auth.models import AuthenticatedSession
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.presentation.live_updates import LiveUpdateHub
from mp_crm.presentation.table_queries import TableQueries
from mp_crm.records.field_editing import FieldAddress


def test_record_notice_has_bounded_authenticated_projection() -> None:
    async def scenario() -> None:
        editing = Mock(spec=FieldEditing)

        async def snapshots(
            _actor: object, addresses: tuple[FieldAddress, ...], *, values: bool = True
        ) -> tuple[dict[str, object], ...]:
            return tuple(
                {"value": "Current"} if values else {"editors": []} for _ in addresses
            )

        editing.snapshots = AsyncMock(side_effect=snapshots)
        context = Mock(spec=AuthenticatedSession)
        context.user = Mock(id=uuid4())
        sessions = Mock(spec=SessionAccess)
        sessions.execute = AsyncMock()

        async def execute(
            _token: object,
            operation: Callable[[AuthenticatedSession], Awaitable[dict[str, object]]],
            *,
            read: bool,
        ) -> dict[str, object]:
            assert read
            return await operation(context)

        sessions.execute.side_effect = execute
        live = FieldEditingLive(editing, sessions, "test-session")
        ids = [uuid4(), uuid4(), uuid4()]
        for record_id in ids:
            for field in ("name", "status"):
                await live.receive(
                    json.dumps(
                        {
                            "type": "field.watch",
                            "requestId": str(uuid4()),
                            "address": {
                                "objectKey": "Task",
                                "recordId": str(record_id),
                                "fieldKey": field,
                            },
                        }
                    )
                )
        editing.snapshots.reset_mock()
        sessions.execute.reset_mock()
        result = await live.project(
            {"type": "records.changed", "records": {"Task": [str(ids[1])]}}
        )
        expected_fields = 2
        projected = result["fields"]
        assert isinstance(projected, list)
        assert len(cast("list[object]", projected)) == expected_fields
        assert sessions.execute.await_count == 1
        editing.snapshots.assert_awaited_once()
        assert all(
            address.record_id == ids[1]
            for address in editing.snapshots.await_args.args[1]
        )
        assert editing.snapshots.await_args.kwargs == {"values": True}
        presence = await live.project(
            {
                "type": "fields.changed",
                "fields": [
                    {"objectKey": "Task", "recordId": str(ids[1]), "fieldKey": "name"}
                ],
            }
        )
        assert presence["fields"] == [{"editors": []}]
        assert editing.snapshots.await_args.kwargs == {"values": False}
        assert not editing.command.called

    asyncio.run(scenario())


def test_websocket_failure_uses_close_instead_of_http_response() -> None:
    app = FastAPI()
    install_error_handlers(app)

    @app.websocket("/live")
    async def failing(socket: WebSocket) -> None:
        await socket.accept()
        raise SQLAlchemyError

    with TestClient(app) as client, client.websocket_connect("/live") as socket:
        with pytest.raises(WebSocketDisconnect) as error:
            socket.receive_json()
        retry_later = 1013
        assert error.value.code == retry_later


def test_edit_command_is_received_while_resync_projection_is_busy() -> None:
    async def scenario() -> None:
        incoming: asyncio.Queue[dict[str, object]] = asyncio.Queue()
        projecting, acknowledged, release = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )
        fields = Mock(spec=FieldEditingLive)

        async def project(
            _actor: object, _update: dict[str, object]
        ) -> dict[str, object]:
            projecting.set()
            await release.wait()
            return {"type": "resync"}

        fields.project_for_actor = AsyncMock(side_effect=project)
        fields.receive = AsyncMock(return_value={"type": "field.ack"})
        socket = Mock(spec=WebSocket)
        socket.receive = AsyncMock(side_effect=incoming.get)

        async def sent(frame: dict[str, object]) -> None:
            if frame.get("type") == "field.ack":
                acknowledged.set()

        socket.send_json = AsyncMock(side_effect=sent)
        subscription = LiveUpdateHub().subscribe()
        subscription.queue.put_nowait({"type": "resync"})
        sessions = Mock(spec=SessionAccess)

        async def execute_actor(
            _token: object,
            operation: Callable[[object], Awaitable[dict[str, object]]],
            *,
            read: bool,
        ) -> dict[str, object]:
            assert read
            return await operation(uuid4())

        sessions.execute_actor = AsyncMock(side_effect=execute_actor)
        task = asyncio.create_task(
            stream_live_updates(
                socket,
                sessions,
                "test-session",
                fields,
                Mock(spec=AuthorizedLiveRecords),
                subscription,
                Mock(spec=TableQueries),
            )
        )
        try:
            await asyncio.wait_for(projecting.wait(), 1)
            incoming.put_nowait({"type": "websocket.receive", "text": "priority"})
            await asyncio.wait_for(acknowledged.wait(), 1)
            assert not release.is_set()
            incoming.put_nowait({"type": "websocket.disconnect"})
            await asyncio.wait_for(task, 1)
            fields.receive.assert_awaited_once_with("priority")
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(scenario())


@pytest.mark.parametrize("count", [1, 10, 50])
def test_compact_frame_has_one_large_envelope_per_identity(count: int) -> None:
    record = {
        "objectKey": "Task",
        "id": str(uuid4()),
        "version": 2,
        "values": {"text": "x" * 65536},
    }
    frame: dict[str, object] = {
        "type": "records.changed",
        "fields": [
            {
                "objectKey": "Task",
                "recordId": record["id"],
                "fieldKey": f"f{index}",
                "record": record,
                "value": index,
            }
            for index in range(count)
        ],
    }
    packed = compact_field_records(frame)
    assert packed["fieldRecords"] == [record]
    fields = cast("list[dict[str, object]]", packed["fields"])
    assert len(fields) == count
    assert all(field["recordIndex"] == 0 and "record" not in field for field in fields)
    assert len(json.dumps(packed)) < 65536 + count * 200 + 500
    assert "record" in cast("list[dict[str, object]]", frame["fields"])[0]


def test_compact_frame_keeps_revocation_and_distinct_records() -> None:
    denied = {"objectKey": "Task", "recordId": str(uuid4()), "unavailable": True}
    rows = [
        {"objectKey": key, "id": "same-id", "values": {"name": key}}
        for key in ("Task", "Contact")
    ]
    frame: dict[str, object] = {"fields": [denied, *({"record": row} for row in rows)]}
    packed = compact_field_records(frame)
    assert packed["fieldRecords"] == rows
    assert packed["fields"] == [denied, {"recordIndex": 0}, {"recordIndex": 1}]
