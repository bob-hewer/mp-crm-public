"""Physical record removal inside an already authorized, locked transaction."""

from typing import TYPE_CHECKING
from uuid import UUID

from sqlalchemy import and_, delete, func, select, tuple_, update
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.records.serialization import record_payload

if TYPE_CHECKING:
    from sqlalchemy import Table
    from sqlalchemy.sql.elements import ColumnElement

    from mp_crm.relations.models import RelationDefinition

from mp_crm.orm.execution.observer import action_change, buffer_for
from mp_crm.orm.presentation.tables import positions
from mp_crm.orm.query_tables import QueryTables
from mp_crm.records.models import ObjectDefinition, RecordResult
from mp_crm.records.storage import identity_table
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference


def _incident_predicates(
    table: "Table",
    relation: "RelationDefinition",
    definition: ObjectDefinition,
    record_id: UUID,
) -> list["ColumnElement[bool]"]:
    predicates: list[ColumnElement[bool]] = []
    if relation.source.id == definition.id:
        predicates.append(table.c.source_id == record_id)
    if any(target.id == definition.id for target in relation.targets):
        predicate = table.c.target_id == record_id
        if relation.spec.polymorphic:
            predicate = and_(predicate, table.c.target_object_id == definition.id)
        predicates.append(predicate)
    return predicates


async def drain_record_edges(  # noqa: PLR0913 - existing deletion owner, bounded batch and actor
    session: AsyncSession,
    definition: ObjectDefinition,
    record: RecordResult,
    graph: RelationGraph,
    *,
    limit: int,
    actor_id: UUID | None,
    tables: QueryTables,
) -> int:
    """Drain one bounded batch, retaining every ordinary unlink event."""
    affected: set[UUID] = set()
    buffer = buffer_for(session)
    removed = 0
    for relation in graph.declared():
        if removed == limit:
            break
        table = tables.relation(relation)
        predicates = _incident_predicates(table, relation, definition, record.id)
        # Keep outgoing and incoming scans separate so each bounded ordered
        # selection can use its directional B-tree, including self-relations.
        for predicate in predicates:
            if removed == limit:
                break
            columns = tuple(table.primary_key.columns)
            selected = (
                select(*columns)
                .where(predicate)
                .order_by(*columns)
                .limit(limit - removed)
            )
            rows = (
                await session.execute(
                    delete(table).where(tuple_(*columns).in_(selected)).returning(table)
                )
            ).mappings()
            for row in rows:
                removed += 1
                source_id, target_id = (
                    UUID(str(row["source_id"])),
                    UUID(str(row["target_id"])),
                )
                affected.add(source_id)
                target = next(
                    (
                        item
                        for item in relation.targets
                        if item.id == row.get("target_object_id")
                    ),
                    relation.targets[0],
                )
                if relation.spec.inverse_field(target.key) is not None:
                    affected.add(target_id)
                if buffer is not None:
                    buffer.relation(
                        relation.id,
                        RecordReference(relation.source.key, source_id),
                        RecordReference(target.key, target_id),
                        added=False,
                    )
    affected.discard(record.id)
    if affected:
        await session.execute(
            update(identity_table)
            .where(identity_table.c.id.in_(affected))
            .values(
                version=identity_table.c.version + 1,
                updated_at=func.now(),
                updated_by_user_id=actor_id,
            )
        )
    return removed


async def delete_record(
    session: AsyncSession,
    definition: ObjectDefinition,
    record: RecordResult,
    *,
    table: "Table",
) -> None:
    """Final physical removal after the common owner has drained all edges."""
    await session.execute(
        delete(positions).where(
            positions.c.record_id == record.id, positions.c.object_id == definition.id
        )
    )
    await session.execute(delete(table).where(table.c.record_id == record.id))
    await session.execute(
        delete(identity_table).where(
            identity_table.c.id == record.id,
            identity_table.c.object_id == definition.id,
        )
    )
    action_change(
        session,
        "record.purge",
        definition.key,
        record.id,
        {"version": record.version, "before": record_payload(record)},
    )
