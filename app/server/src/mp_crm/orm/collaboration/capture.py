"""Opted-in field history shares the journal transaction, including relations."""

from dataclasses import dataclass
from dataclasses import field as dataclass_field
from typing import cast
from uuid import UUID

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.core.execution.changes import Change
from mp_crm.core.execution.json_codec import RECORD_CHANGE_BYTES, json_object
from mp_crm.orm.collaboration.favorite_notifications import notify_feed_recipients
from mp_crm.orm.collaboration.tables import feed
from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.records.field_catalogue import (
    AUTHOR_KEYS,
    payload_field_values,
    readable_fields,
)
from mp_crm.records.models import FieldDefinition, ObjectDefinition
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, objects_table
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RelationDefinition


@dataclass
class FeedDelta:
    definition: ObjectDefinition
    record_id: UUID
    author_id: UUID | None
    automated: bool = False
    event_type: str = "record.update"
    changes: dict[str, object] = dataclass_field(
        default_factory=lambda: dict[str, object]()
    )


def _value_change(
    field: FieldDefinition,
    before: object,
    after: object,
    *,
    before_present: bool = True,
    after_present: bool = True,
) -> dict[str, object]:
    author = field.storage == "envelope" and field.key in AUTHOR_KEYS
    return {
        "fieldId": str(field.id),
        "fieldType": "relation" if author else field.type,
        "before": {"objectKey": "User", "id": before}
        if author and before is not None
        else before,
        "after": {"objectKey": "User", "id": after}
        if author and after is not None
        else after,
        "beforePresent": before_present,
        "afterPresent": after_present,
    }


def _scalar(delta: FeedDelta, change: Change) -> None:
    details = json_object(
        change.details_json, record=True, maximum_bytes=RECORD_CHANGE_BYTES
    )
    before = cast("dict[str, object]", details.get("before") or {})
    after = cast("dict[str, object]", details.get("after") or {})
    previous = payload_field_values(before)
    current = payload_field_values(after)
    delta.event_type = change.event_type
    for field in readable_fields(delta.definition):
        if (
            field.show_in_feed
            and not field.archived
            and field.type not in {"relation", "relation_many"}
            and (field.key in previous or field.key in current)
            and (
                previous.get(field.key) != current.get(field.key)
                or (field.key in previous) != (field.key in current)
            )
        ):
            delta.changes[field.key] = _value_change(
                field,
                previous.get(field.key),
                current.get(field.key),
                before_present=field.key in previous,
                after_present=field.key in current,
            )


async def _relations(
    executor: AsyncSession | AsyncConnection,
    relation: RelationDefinition,
    changes: tuple[Change, ...],
    deltas: dict[tuple[str, UUID], FeedDelta],
) -> None:
    edges = [
        change
        for change in changes
        if change.event_type.startswith("relation.")
        and json_object(change.details_json).get("relationId") == str(relation.id)
    ]
    if not edges:
        return
    table = relation_query_table(relation)
    # A self-relation has both roles on the same object. Process each role
    # independently so its inverse field is captured as well as its source.
    for delta, reverse in (
        (delta, reverse)
        for delta in tuple(deltas.values())
        for reverse in (False, True)
    ):
        inverse = relation.spec.inverse_field(delta.definition.key)
        if not reverse and delta.definition.id == relation.source.id:
            field_key, many = relation.spec.source_field, relation.spec.source_many
            rows = (
                await executor.execute(
                    select(table).where(table.c.source_id == delta.record_id)
                )
            ).mappings()
            current = {
                (
                    next(
                        item.key
                        for item in relation.targets
                        if item.id == row["target_object_id"]
                    )
                    if "target_object_id" in table.c
                    else relation.targets[0].key,
                    row["target_id"],
                )
                for row in rows
            }
            relevant = [
                change for change in edges if change.record_id == delta.record_id
            ]
            endpoints = [
                (
                    str(json_object(change.details_json)["targetKey"]),
                    UUID(str(json_object(change.details_json)["targetId"])),
                    change,
                )
                for change in relevant
            ]
        elif reverse and inverse is not None:
            field_key, many = inverse, relation.spec.target_many
            conditions = [table.c.target_id == delta.record_id]
            if "target_object_id" in table.c:
                conditions.append(table.c.target_object_id == delta.definition.id)
            rows = (
                await executor.execute(select(table.c.source_id).where(*conditions))
            ).scalars()
            current = {(relation.source.key, identity) for identity in rows}
            relevant = [
                change
                for change in edges
                if json_object(change.details_json)["targetId"] == str(delta.record_id)
                and json_object(change.details_json)["targetKey"]
                == delta.definition.key
            ]
            endpoints = [
                (change.object_key, change.record_id, change)
                for change in relevant
                if change.record_id is not None
            ]
        else:
            continue
        field = delta.definition.field(field_key)
        if not field.show_in_feed or not endpoints:
            continue
        previous = current.copy()
        for key, identity, change in endpoints:
            if json_object(change.details_json)["before"]:
                previous.add((key, identity))
            else:
                previous.discard((key, identity))
        if previous != current:
            before = [
                {"objectKey": key, "id": str(identity)}
                for key, identity in sorted(previous)
            ]
            after = [
                {"objectKey": key, "id": str(identity)}
                for key, identity in sorted(current)
            ]
            delta.changes[field_key] = _value_change(
                field,
                before if many else next(iter(before), None),
                after if many else next(iter(after), None),
            )


async def capture_feed(
    executor: AsyncSession | AsyncConnection, changes: tuple[Change, ...]
) -> None:
    if (
        not changes
        or await executor.scalar(select(func.to_regclass(objects_table.name))) is None
    ):
        return
    definitions = {item.key: item for item in await Registry().all(executor)}
    graph = RelationGraph(tuple(definitions.values()))
    deltas: dict[tuple[str, UUID], FeedDelta] = {}
    for change in changes:
        addresses = [(change.object_key, change.record_id)]
        if change.event_type.startswith("relation."):
            details = json_object(change.details_json)
            addresses.append(
                (str(details["targetKey"]), UUID(str(details["targetId"])))
            )
        for key, record_id in addresses:
            definition = definitions.get(key)
            if definition is None or not definition.feed_enabled or record_id is None:
                continue
            delta = deltas.setdefault(
                (key, record_id),
                FeedDelta(definition, record_id, change.context.actor_user_id),
            )
            delta.automated |= change.context.origin in {
                "workflow",
                "worker",
                "schedule",
            }
            if key == change.object_key and change.event_type in {
                "record.create",
                "record.update",
                "record.calculate",
            }:
                _scalar(delta, change)
    for relation in graph.all():
        await _relations(executor, relation, changes, deltas)
    for delta in deltas.values():
        await _write_feed_entry(executor, delta, graph)


async def _write_feed_entry(
    executor: AsyncSession | AsyncConnection, delta: FeedDelta, graph: RelationGraph
) -> None:
    if delta.changes and await executor.scalar(
        select(identity_table.c.id).where(
            identity_table.c.object_id == delta.definition.id,
            identity_table.c.id == delta.record_id,
        )
    ):
        await executor.execute(
            feed.insert().values(
                object_id=delta.definition.id,
                record_id=delta.record_id,
                author_id=delta.author_id,
                event_type=delta.event_type,
                changes=delta.changes,
            )
        )
        if delta.automated or delta.author_id is not None:
            await notify_feed_recipients(executor, delta, graph)
