"""Durable change-side producer fences, never polled by browser requests."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING, Literal, cast

from sqlalchemy import Text, func, select, update
from sqlalchemy import cast as sql_cast

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.execution.errors import ExecutionSchemaError
from mp_crm.orm.execution.tables import cache_revisions

if TYPE_CHECKING:
    from collections.abc import Iterable

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

    from mp_crm.core.execution.changes import Change

type CacheDomain = Literal["metadata", "ui", "workflow", "preferences", "identity"]
CACHE_DOMAINS: frozenset[CacheDomain] = frozenset(
    {"metadata", "ui", "workflow", "preferences", "identity"}
)
_IDENTITY_OBJECTS = {"User", "Group", "Role"}
_RECORD_MUTATIONS = {
    "record.create",
    "record.update",
    "record.calculate",
    "record.archive",
    "record.restore",
    "record.delete",
    "record.purge",
}
_DIRECT: dict[str, tuple[CacheDomain, ...]] = {
    "schema.publish": ("metadata", "ui"),
    "configuration.publish": ("ui",),
    "layout.publish": ("ui",),
    "layout.reset": ("ui",),
    "workflow.published": ("workflow",),
    "workflow.activation_changed": ("workflow",),
    "workflow.action_saved": ("workflow",),
    "ui.preferences.update": ("preferences",),
}


def domains_for_changes(changes: Iterable[Change]) -> frozenset[CacheDomain]:
    result: set[CacheDomain] = set()
    for change in changes:
        event = change.event_type
        result.update(_DIRECT.get(event, ()))
        if event.startswith(("auth.", "identity.", "access.")):
            result.add("identity")
        elif event in _RECORD_MUTATIONS and change.object_key in _IDENTITY_OBJECTS:
            result.add("identity")
            if change.object_key == "User":
                result.add("preferences")
        elif event in {"relation.link", "relation.unlink"}:
            details: object = json.loads(change.details_json)
            if change.object_key in _IDENTITY_OBJECTS and (
                is_string_object(details)
                and isinstance(details.get("targetKey"), str)
                and details.get("targetKey") in _IDENTITY_OBJECTS
            ):
                result.add("identity")
    return frozenset(result)


async def read_revisions(
    executor: AsyncConnection | AsyncSession,
) -> dict[CacheDomain, int]:
    rows = (
        await executor.execute(
            select(cache_revisions.c.domain, cache_revisions.c.revision)
        )
    ).all()
    if frozenset(cast("CacheDomain", row[0]) for row in rows) != CACHE_DOMAINS or any(
        type(row[1]) is not int or row[1] < 1 for row in rows
    ):
        raise ExecutionSchemaError
    return {cast("CacheDomain", row[0]): row[1] for row in rows}


async def bump_revisions(
    executor: AsyncConnection | AsyncSession, domains: Iterable[CacheDomain]
) -> None:
    """One increment per domain and database transaction, including nested flushes.

    A persisted full PostgreSQL transaction ID makes deduplication rollback-safe
    across both Session and Connection callers without connection-local state.
    Heartbeat/session producers may call this explicitly when they bypass audit.
    """
    affected = frozenset(domains)
    if not affected:
        return
    if not affected <= CACHE_DOMAINS:
        raise ExecutionSchemaError
    transaction = sql_cast(func.pg_current_xact_id(), Text())
    await executor.execute(
        update(cache_revisions)
        .where(
            cache_revisions.c.domain.in_(sorted(affected)),
            cache_revisions.c.transaction_id.is_distinct_from(transaction),
        )
        .values(revision=cache_revisions.c.revision + 1, transaction_id=transaction)
    )
