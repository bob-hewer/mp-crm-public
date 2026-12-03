"""Structural fan-out matrix; PostgreSQL auth/ACL is covered separately."""

import asyncio
import json
from collections.abc import Awaitable, Callable
from unittest.mock import AsyncMock, Mock
from uuid import UUID, uuid4

import pytest

from mp_crm.api.field_editing_live import FieldEditingLive
from mp_crm.api.live_routes import project_update
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.live_records import AuthorizedLiveRecords
from mp_crm.core.auth.models import AuthenticatedSession
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.records.field_editing import FieldAddress
from tests.value_assertions import object_items


@pytest.mark.parametrize("consumers", [1, 10, 50])
@pytest.mark.parametrize("watched", [1, 50])
def test_projection_auth_count_depends_on_connections_not_records(
    consumers: int, watched: int
) -> None:
    async def scenario() -> None:
        actor = uuid4()
        editing = Mock(spec=FieldEditing)

        async def snapshots(
            _actor: UUID, addresses: tuple[FieldAddress, ...], *, values: bool
        ) -> tuple[dict[str, object], ...]:
            return tuple(
                {
                    "objectKey": address.object_key,
                    "recordId": str(address.record_id),
                    "fieldKey": address.field_key,
                    "value": "value" if values else None,
                }
                for address in addresses
            )

        editing.snapshots = AsyncMock(side_effect=snapshots)
        sessions = Mock(spec=SessionAccess)

        async def execute_actor(
            _token: str, operation: Callable[[UUID], Awaitable[object]], *, read: bool
        ) -> object:
            assert read
            return await operation(actor)

        context = Mock(spec=AuthenticatedSession)
        context.user = Mock(id=actor)

        async def execute(
            _token: str,
            operation: Callable[[AuthenticatedSession], Awaitable[object]],
            *,
            read: bool,
        ) -> object:
            assert read
            return await operation(context)

        sessions.execute_actor = AsyncMock(side_effect=execute_actor)
        sessions.execute = AsyncMock(side_effect=execute)
        records = Mock(spec=AuthorizedLiveRecords)

        async def project_scopes(_actor: UUID, scopes: object) -> object:
            return scopes

        records.project = AsyncMock(side_effect=project_scopes)
        addresses = [
            {"objectKey": "Task", "recordId": str(uuid4()), "fieldKey": "name"}
            for _ in range(watched)
        ]
        connections = [
            FieldEditingLive(editing, sessions, "test") for _ in range(consumers)
        ]
        for connection in connections:
            await connection.receive(
                json.dumps(
                    {
                        "type": "field.watch",
                        "requestId": str(uuid4()),
                        "addresses": addresses,
                    }
                )
            )
        sessions.execute.reset_mock()
        editing.snapshots.reset_mock()
        update: dict[str, object] = {
            "type": "records.changed",
            "sequence": 1,
            "records": {"Task": [row["recordId"] for row in addresses]},
            "relations": {},
        }
        frames = await asyncio.gather(
            *(
                project_update(sessions, "test", connection, records, update)
                for connection in connections
            )
        )
        assert sessions.execute_actor.await_count == consumers
        assert sessions.execute.await_count == 0
        assert editing.snapshots.await_count == consumers
        assert all(len(object_items(frame["fields"])) == watched for frame in frames)

    asyncio.run(scenario())
