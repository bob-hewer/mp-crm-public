"""Transactional PostgreSQL invalidations shared by API and worker processes."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import psycopg
from sqlalchemy import event, text
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.core.presentation.live_updates import (
    RecordScopes,
    live_event_types,
    parse_presentation_resources,
    parse_record_scopes,
    preference_actors,
    preference_version,
    presentation_resources,
    record_scopes,
    relation_scopes,
)

if TYPE_CHECKING:
    from mp_crm.core.execution.changes import Change
    from mp_crm.core.presentation.live_updates import LiveUpdateHub

CHANNEL = "mp_crm_live"
MAX_NOTIFY_BYTES = 7500
logger = logging.getLogger(__name__)
_COMMIT_KEY = "mp_crm_live_commit_receipt"


@event.listens_for(Engine, "commit")
@event.listens_for(Engine, "rollback")
def _clear_receipt(connection: Connection) -> None:
    # Invalidated connections have already discarded their receipt; reading
    # info during rollback must not reconnect and mask cancellation/disconnect.
    if connection.closed or connection.invalidated:
        return
    connection.info.pop(_COMMIT_KEY, None)


def current_live_receipt(connection: AsyncConnection) -> str | None:
    value = connection.info.get(_COMMIT_KEY)
    return value if isinstance(value, str) else None


async def notify_changes(
    executor: AsyncSession | AsyncConnection, changes: tuple[Change, ...]
) -> None:
    for actor in preference_actors(changes):
        await _notify(
            executor,
            "preferences.changed",
            None,
            actor_id=actor,
            preferences_revision=preference_version(changes, actor),
        )
    for kind in live_event_types(changes):
        await _notify(
            executor,
            kind,
            record_scopes(changes) if kind == "records.changed" else None,
            resources=presentation_resources(changes)
            if kind == "presentation.changed"
            else None,
            relations=relation_scopes(changes) if kind == "records.changed" else None,
        )


async def notify_records(
    executor: AsyncSession,
    records: RecordScopes,
    *,
    relations: RecordScopes | None = None,
) -> None:
    if records:
        await _notify(executor, "records.changed", records, relations=relations)


async def _notify(  # noqa: PLR0913 - private routing, relation and preference scopes
    executor: AsyncSession | AsyncConnection,
    kind: str,
    records: RecordScopes | None,
    *,
    actor_id: str | None = None,
    relations: RecordScopes | None = None,
    preferences_revision: int | None = None,
    resources: tuple[str, ...] | None = None,
) -> None:
    payload: dict[str, object] = {"type": kind}
    if resources is not None:
        payload["resources"] = list(resources)
    if preferences_revision is not None:
        payload["preferenceVersion"] = preferences_revision
    if kind == "records.changed":
        connection = (
            await executor.connection()
            if isinstance(executor, AsyncSession)
            else executor
        )
        receipt = current_live_receipt(connection)
        if receipt is None:
            receipt = str(uuid4())
            connection.info[_COMMIT_KEY] = receipt
        payload["commitIds"] = [receipt]
    if actor_id is not None:
        payload["actorId"] = actor_id
    if records is not None:
        payload["records"] = records
    if relations is not None:
        payload["relations"] = relations
    encoded = json.dumps(payload)
    if len(encoded.encode("utf-8")) > MAX_NOTIFY_BYTES:
        # NOTIFY is bounded; large transactions conservatively invalidate all records.
        encoded = json.dumps(
            {"type": "resync" if kind == "presentation.changed" else kind}
        )
    await executor.execute(
        text("SELECT pg_notify(:channel, :payload)"),
        {"channel": CHANNEL, "payload": encoded},
    )


async def listen_changes(database_url: str, hub: LiveUpdateHub) -> None:
    """One dedicated connection per API process, no polling or record payloads."""
    dsn = database_url.replace("postgresql+psycopg://", "postgresql://", 1)
    connected_once = False
    while True:
        try:
            async with await psycopg.AsyncConnection.connect(
                dsn, autocommit=True
            ) as connection:
                await connection.execute("LISTEN mp_crm_live")
                # Reconnect may have missed notifications: active clients reread once.
                reason = (
                    "listener-reconnected" if connected_once else "listener-connected"
                )
                connected_once = True
                hub.publish("resync", reason=reason)
                logger.info("Live listener ready: %s", reason)
                async for notification in connection.notifies():
                    raw: object = json.loads(notification.payload)
                    if isinstance(raw, dict):
                        message = cast("dict[str, object]", raw)
                        kind = message.get("type")
                        if isinstance(kind, str) and kind in {
                            "records.changed",
                            "presentation.changed",
                            "resync",
                            "preferences.changed",
                            "metadata.changed",
                            "navigation.changed",
                            "operations.changed",
                            "workflows.changed",
                            "fields.changed",
                        }:
                            actor = message.get("actorId")
                            if kind == "preferences.changed" and not isinstance(
                                actor, str
                            ):
                                continue
                            hub.publish(
                                kind,
                                parse_record_scopes(message.get("records")),
                                actor_id=actor if isinstance(actor, str) else None,
                                fields=message.get("fields"),
                                resources=parse_presentation_resources(
                                    message.get("resources")
                                ),
                                relations=parse_record_scopes(message.get("relations")),
                                commit_ids=message.get("commitIds"),
                                preference_version=message.get("preferenceVersion"),
                            )
        except (psycopg.Error, OSError, ValueError):
            logger.warning("Live notification connection interrupted; reconnecting")
            await asyncio.sleep(2)
