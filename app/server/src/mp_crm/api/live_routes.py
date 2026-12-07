"""Authenticated websocket transport for field coordination and invalidation."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, Annotated, Literal, cast
from uuid import UUID

from dishka.integrations.fastapi import FromDishka, inject
from fastapi import APIRouter, WebSocket
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError
from starlette.websockets import WebSocketDisconnect

from mp_crm.api.auth_policy import AuthHttpPolicy
from mp_crm.api.field_editing_live import (
    MAX_FRAME_SIZE,
    FieldEditingLive,
    compact_field_records,
)
from mp_crm.core.access.errors import AccessError
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.live_records import AuthorizedLiveRecords
from mp_crm.core.auth.errors import AuthenticationRequiredError, CsrfRejectedError
from mp_crm.core.auth.session_access import SessionAccess
from mp_crm.core.identity.errors import IdentityError
from mp_crm.core.presentation.live_updates import (
    LiveUpdateHub,
    parse_presentation_resources,
    parse_record_scopes,
)
from mp_crm.presentation.table_queries import TableQueries
from mp_crm.records.errors import RecordError
from mp_crm.records.operation_scope import record_operation

router = APIRouter(tags=["Live updates"])
TABLE_COLOR_REQUEST_ID_LIMIT = 80

if TYPE_CHECKING:
    from mp_crm.core.presentation.live_updates import LiveSubscription


async def _validate_session(sessions: SessionAccess, token: str | None) -> str:
    async def accepted(actor: UUID) -> str:
        return str(actor)

    return await sessions.execute_actor(token, accepted, read=True)


class ObjectSubscription(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["records.subscribe"]
    objects: (
        list[Annotated[str, StringConstraints(pattern=r"^[A-Za-z][A-Za-z0-9_]{0,62}$")]]
        | None
    ) = Field(max_length=128)


class TableColorsRead(BaseModel):
    model_config = ConfigDict(extra="forbid")
    type: Literal["table-colors.read"]
    request_id: str = Field(
        alias="requestId", min_length=1, max_length=TABLE_COLOR_REQUEST_ID_LIMIT
    )
    object_key: str = Field(alias="objectKey", pattern=r"^[A-Z][A-Za-z0-9]{0,62}$")
    ids: list[UUID] = Field(min_length=1, max_length=100)


async def _table_colors(
    tables: TableQueries,
    sessions: SessionAccess,
    token: str | None,
    message: dict[str, object],
) -> dict[str, object]:
    raw_id = message.get("requestId")
    error: dict[str, object] = {"type": "table-colors.error"}
    if isinstance(raw_id, str) and 1 <= len(raw_id) <= TABLE_COLOR_REQUEST_ID_LIMIT:
        error["requestId"] = raw_id
    try:
        command = TableColorsRead.model_validate(message)
        with record_operation(frozenset({command.object_key})):
            result = await sessions.execute_actor(
                token,
                lambda actor: tables.colors(
                    actor, command.object_key, tuple(command.ids)
                ),
                read=True,
            )
    except ValidationError, AccessError, IdentityError, RecordError:
        return error
    return {"type": "table-colors.result", "requestId": command.request_id, **result}


async def _receive(  # noqa: PLR0913 - authenticated connection and its subscription owners
    websocket: WebSocket,
    fields: FieldEditingLive,
    data: object,
    subscription: LiveSubscription,
    sessions: SessionAccess,
    token: str | None,
    tables: TableQueries,
) -> None:
    if isinstance(data, str):
        if len(data) <= MAX_FRAME_SIZE:
            try:
                message: object = json.loads(data)
            except ValueError:
                message = None
            if isinstance(message, dict):
                command_message = cast("dict[str, object]", message)
                if command_message.get("type") == "table-colors.read":
                    await websocket.send_json(
                        await _table_colors(tables, sessions, token, command_message)
                    )
                    return
            if (
                isinstance(message, dict)
                and cast("dict[str, object]", message).get("type")
                == "records.subscribe"
            ):
                try:
                    command = ObjectSubscription.model_validate_json(data)
                except ValidationError:
                    await websocket.send_json({"type": "records.subscription-error"})
                    return
                objects = command.objects
                await _validate_session(sessions, token)
                subscription.objects = None if objects is None else frozenset(objects)
                await websocket.send_json(
                    {"type": "records.subscribed", "objects": objects}
                )
                return
        reply = await fields.receive(data)
        await websocket.send_json(
            compact_field_records(reply)
            if websocket.query_params.get("fieldRecords") == "1"
            else reply
        )


async def project_update(
    sessions: SessionAccess,
    token: str | None,
    fields: FieldEditingLive,
    records: AuthorizedLiveRecords,
    update: dict[str, object],
) -> dict[str, object]:
    async def batch(actor: UUID) -> dict[str, object]:
        current = await fields.project_for_actor(actor, update)
        return await project_scopes(actor, current)

    async def project_scopes(
        actor: UUID, current: dict[str, object]
    ) -> dict[str, object]:
        result = dict(current)
        if current.get("type") == "presentation.changed":
            resources = parse_presentation_resources(current.get("resources"))
            if resources is None:
                return {**result, "type": "resync", "resources": []}
            result["resources"] = await records.presentation_resources(actor, resources)
        for name in ("records", "relations"):
            scopes = parse_record_scopes(current.get(name))
            if scopes is not None:
                result[name] = await records.project(actor, scopes)
        return result

    try:
        return await sessions.execute_actor(token, batch, read=True)
    except RecordError, AccessError, IdentityError:
        # A deleted/denied record or calculation budget can reject the batch.
        # Its UoW has rolled back: isolate failures through the existing per-record
        # path, never reuse a rollback-only transaction or cached authorization.
        current = await fields.project(update)
        return await sessions.execute_actor(
            token, lambda actor: project_scopes(actor, current), read=True
        )


@router.websocket("/api/live")
@inject
async def live_updates(  # noqa: PLR0913 - injected websocket dependencies
    websocket: WebSocket,
    sessions: FromDishka[SessionAccess],
    policy: FromDishka[AuthHttpPolicy],
    hub: FromDishka[LiveUpdateHub],
    records: FromDishka[AuthorizedLiveRecords],
    editing: FromDishka[FieldEditing],
    tables: FromDishka[TableQueries],
) -> None:
    try:
        policy.require_origin(websocket, mutation=True)
        token = policy.token(websocket)
        actor_id = await _validate_session(sessions, token)
    except AuthenticationRequiredError, CsrfRejectedError:
        await websocket.close(code=1008, reason="Authentication required")
        return

    await websocket.accept()
    subscription = hub.subscribe(actor_id)
    fields = FieldEditingLive(editing, sessions, token)
    subscription.watched_objects = lambda: fields.watched_objects
    try:
        await stream_live_updates(
            websocket, sessions, token, fields, records, subscription, tables
        )
    except AuthenticationRequiredError:
        await websocket.close(code=1008, reason="Authentication required")
    except WebSocketDisconnect:
        return
    finally:
        hub.unsubscribe(subscription)
        await fields.close()


async def _cancel_tasks(tasks: tuple[asyncio.Task[object] | None, ...]) -> None:
    cleanup = [task for task in tasks if task is not None]
    for task in cleanup:
        task.cancel()
    await asyncio.gather(*cleanup, return_exceptions=True)


async def stream_live_updates(  # noqa: PLR0913 - one authenticated websocket and its owners
    websocket: WebSocket,
    sessions: SessionAccess,
    token: str | None,
    fields: FieldEditingLive,
    records: AuthorizedLiveRecords,
    subscription: LiveSubscription,
    tables: TableQueries,
) -> None:
    receive_task = asyncio.create_task(websocket.receive())
    update_task: asyncio.Task[dict[str, object]] | None = asyncio.create_task(
        subscription.queue.get()
    )
    projection_task: asyncio.Task[dict[str, object]] | None = None
    try:
        await websocket.send_json(
            {"type": "connected", "sequence": subscription.sequence}
        )
        while True:
            tasks = {receive_task}
            if update_task is not None:
                tasks.add(update_task)
            if projection_task is not None:
                tasks.add(projection_task)
            done, _ = await asyncio.wait(
                tasks,
                return_when=asyncio.FIRST_COMPLETED,
            )
            if receive_task in done:
                message = receive_task.result()
                if message["type"] == "websocket.disconnect":
                    break
                await _receive(
                    websocket,
                    fields,
                    message.get("text"),
                    subscription,
                    sessions,
                    token,
                    tables,
                )
                receive_task = asyncio.create_task(websocket.receive())
            if update_task is not None and update_task in done:
                update = update_task.result()
                # Projection runs in its own transaction context. Receiving edit
                # commands stays responsive even during a large reconnect resync.
                projection_task = asyncio.create_task(
                    project_update(sessions, token, fields, records, update)
                )
                update_task = None
            if projection_task is not None and projection_task in done:
                frame = projection_task.result()
                await websocket.send_json(
                    compact_field_records(frame)
                    if websocket.query_params.get("fieldRecords") == "1"
                    else frame
                )
                projection_task = None
                update_task = asyncio.create_task(subscription.queue.get())
    finally:
        await _cancel_tasks((receive_task, update_task, projection_task))
