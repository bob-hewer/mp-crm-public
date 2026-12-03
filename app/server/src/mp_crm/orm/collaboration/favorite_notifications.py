"""Debounce feed notifications per subscriber and record in the journal transaction."""

from collections import defaultdict
from datetime import datetime, timedelta
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.orm.collaboration.tables import favorites
from mp_crm.orm.push_delivery import queue_notification_push
from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.storage import identity_table
from mp_crm.records.storage import user_notifications as inbox
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from mp_crm.orm.collaboration.capture import FeedDelta


async def _recipients(
    executor: AsyncSession | AsyncConnection,
    definition: ObjectDefinition,
    record_id: UUID,
    graph: RelationGraph,
) -> dict[UUID, set[str]]:
    candidates = select(favorites).where(
        favorites.c.object_id == definition.id, favorites.c.record_id == record_id
    )
    rows = (
        await executor.execute(
            candidates.order_by(favorites.c.recipient).with_for_update()
        )
    ).mappings()
    recipients: dict[UUID, set[str]] = defaultdict(set)
    for row in rows:
        recipients[row["recipient"]].add("favorites")
    if definition.key != "Task":
        creator = await executor.scalar(
            select(identity_table.c.created_by_user_id).where(
                identity_table.c.id == record_id
            )
        )
        if creator is not None:
            recipients[creator].add("creator")
        if definition.owner_field:
            edge = relation_query_table(
                graph.endpoint(definition.key, definition.owner_field)
            )
            owner = await executor.scalar(
                select(edge.c.target_id).where(edge.c.source_id == record_id)
            )
            if owner is not None:
                recipients[owner].add("responsible")
    return recipients


async def notify_feed_recipients(
    executor: AsyncSession | AsyncConnection, delta: "FeedDelta", graph: RelationGraph
) -> None:
    definition, record_id = delta.definition, delta.record_id
    exclude = None if delta.automated else delta.author_id
    recipients = await _recipients(executor, definition, record_id, graph)
    for recipient, categories in recipients.items():
        if recipient == exclude:
            continue
        now = cast(
            "datetime", await executor.scalar(select(func.statement_timestamp()))
        )
        visible_at = now + timedelta(seconds=3)
        prefix = f"{record_id}:{exclude or 'automation'}:"
        previous = (
            (
                await executor.execute(
                    select(inbox)
                    .where(
                        inbox.c.recipient == recipient,
                        inbox.c.kind == "record_feed",
                        inbox.c.delivery_key.startswith(prefix),
                        inbox.c.created_at > now,
                        inbox.c.read_at.is_(None),
                        inbox.c.dismissed_at.is_(None),
                    )
                    .limit(1)
                )
            )
            .mappings()
            .first()
        )
        changed = set(delta.changes)
        if previous:
            changed.update(previous["payload"]["fields"])
        payload = {
            "objectKey": definition.key,
            "recordId": str(record_id),
            "fields": sorted(changed),
            "categories": sorted(categories),
        }
        if previous:
            await executor.execute(
                update(inbox)
                .where(inbox.c.id == previous["id"])
                .values(payload=payload, created_at=visible_at)
            )
        else:
            identity = uuid4()
            await executor.execute(
                inbox.insert().values(
                    id=identity,
                    recipient=recipient,
                    kind="record_feed",
                    delivery_key=prefix + str(identity),
                    created_at=visible_at,
                    payload=payload,
                )
            )
            await queue_notification_push(executor, identity, recipient, visible_at)
