"""Direct schema publications journal and invalidate after the actual PG commit."""

from __future__ import annotations

import asyncio
import json
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import psycopg
import pytest
from sqlalchemy import func, inspect, select, text

from mp_crm.orm.configuration.removals import removal_options
from mp_crm.orm.execution.tables import audit
from mp_crm.records.definitions import parse_definition
from mp_crm.records.publication_options import PublicationOptions
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import objects_table, record_table
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.removals import SchemaRemovals
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
KEPT = "KeptPublicationObject"
REMOVED = "RemovedPublicationObject"


class ExpectedRollbackError(Exception):
    pass


def object_removal(applied: Sequence[ObjectDefinition], key: str) -> SchemaRemovals:
    """Confirm the object and all its owned relations from the applied snapshot."""
    _, removals = removal_options(
        applied, [item for item in applied if item.key != key]
    )
    return removals


def document(key: str) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": key,
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }


async def publish(
    harness: IdentityHarness,
    keys: tuple[str, ...],
    publication: PublicationOptions | None = None,
) -> None:
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection,
            [parse_definition(document(key)) for key in keys],
            publication=publication,
        )


async def sequence(harness: IdentityHarness) -> int:
    async with harness.database.engine.connect() as connection:
        return int(await connection.scalar(select(func.max(audit.c.sequence))) or 0)


async def summaries(harness: IdentityHarness, after: int) -> list[dict[str, object]]:
    async with harness.database.engine.connect() as connection:
        return [
            cast("dict[str, object]", json.loads(details))
            for details in (
                await connection.execute(
                    select(audit.c.details_json)
                    .where(
                        audit.c.event_type == "schema.publish",
                        audit.c.sequence > after,
                    )
                    .order_by(audit.c.sequence)
                )
            ).scalars()
        ]


async def committed_notifications(
    harness: IdentityHarness,
    operation: Callable[[], Awaitable[None]],
) -> tuple[str, ...]:
    """Drain a real LISTEN stream to a sentinel committed after the operation."""
    dsn = harness.settings.database_url.get_secret_value().replace(
        "postgresql+psycopg://", "postgresql://", 1
    )
    token = uuid4().hex
    kinds: list[str] = []
    async with await psycopg.AsyncConnection.connect(dsn, autocommit=True) as listener:
        await listener.execute("LISTEN mp_crm_live")
        await operation()
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                text("SELECT pg_notify('mp_crm_live', :payload)"),
                {
                    "payload": json.dumps({"type": "test.sentinel", "token": token}),
                },
            )
        async with asyncio.timeout(3):
            async for notification in listener.notifies():
                payload = cast("dict[str, object]", json.loads(notification.payload))
                if payload == {"type": "test.sentinel", "token": token}:
                    return tuple(kinds)
                kind = payload.get("type")
                assert isinstance(kind, str)
                kinds.append(kind)
    raise AssertionError


def test_direct_pure_object_removal_is_journaled_and_invalidates_metadata() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await publish(harness, (KEPT, REMOVED))
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            removed = await registry.get(connection, REMOVED)
            removals = object_removal(await registry.all(connection), REMOVED)
        before = await sequence(harness)
        publication = PublicationOptions(removals=removals)
        kinds = await committed_notifications(
            harness, lambda: publish(harness, (KEPT,), publication)
        )
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(objects_table.c.id).where(objects_table.c.id == removed.id)
                )
                is None
            )
            assert record_table(removed).name not in await connection.run_sync(
                lambda sync: inspect(sync).get_table_names()
            )
        events = await summaries(harness, before)
        print(  # noqa: T201 - sanitized defect evidence
            json.dumps(
                {
                    "case": "pure-removal",
                    "schemaSummaries": events,
                    "committedNotifications": kinds,
                }
            )
        )
        assert len(events) == 1
        assert events[0]["objects"] == [REMOVED]
        assert "metadata.changed" in kinds
        assert "navigation.changed" in kinds

    run_identity_scenario(scenario)


def test_direct_object_creation_invalidates_metadata_without_configuration_event() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        before = await sequence(harness)
        kinds = await committed_notifications(
            harness, lambda: publish(harness, (KEPT,))
        )
        events = await summaries(harness, before)
        print(  # noqa: T201 - sanitized defect evidence
            json.dumps(
                {
                    "case": "direct-create",
                    "schemaSummaries": events,
                    "committedNotifications": kinds,
                }
            )
        )
        assert len(events) == 1
        assert events[0]["objects"] == [KEPT]
        assert "metadata.changed" in kinds
        assert "navigation.changed" in kinds

    run_identity_scenario(scenario)


def test_noop_and_rollback_have_no_publication_or_metadata_notification() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await publish(harness, (KEPT, REMOVED))
        before = await sequence(harness)
        assert (
            await committed_notifications(
                harness, lambda: publish(harness, (KEPT, REMOVED))
            )
            == ()
        )
        assert await summaries(harness, before) == []
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            removed = await registry.get(connection, REMOVED)
            removals = object_removal(await registry.all(connection), REMOVED)

        async def aborted() -> None:
            applier = await harness.container.get(SchemaApplier)
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection,
                    [parse_definition(document(KEPT))],
                    publication=PublicationOptions(
                        removals=removals,
                    ),
                )
                raise ExpectedRollbackError

        async def rollback() -> None:
            with pytest.raises(ExpectedRollbackError):
                await aborted()

        assert await committed_notifications(harness, rollback) == ()
        assert await summaries(harness, before) == []
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(objects_table.c.id).where(objects_table.c.id == removed.id)
                )
                == removed.id
            )
            assert record_table(removed).name in await connection.run_sync(
                lambda sync: inspect(sync).get_table_names()
            )

    run_identity_scenario(scenario)
