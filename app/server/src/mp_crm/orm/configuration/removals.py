"""Resolve stable deletion identities from a locked applied registry snapshot."""

from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.records.models import ObjectDefinition
from mp_crm.records.removals import SchemaRemovals
from mp_crm.records.storage import record_table
from mp_crm.relations.graph import RelationGraph


async def empty_schedule_field_ids(
    connection: AsyncConnection | AsyncSession,
    definition: ObjectDefinition,
    keys: frozenset[str],
) -> frozenset[UUID] | None:
    """Check physical rows under the publication fence, including the trash."""
    fields = [field for field in definition.fields if field.key in keys]
    if not fields:
        return frozenset()
    table = record_table(definition)
    values = [
        table.c[field.key].is_(True)
        if field.type == "boolean"
        else table.c[field.key].is_not(None)
        for field in fields
    ]
    used = await connection.scalar(
        select(select(1).select_from(table).where(or_(*values)).exists())
    )
    return None if used else frozenset(field.id for field in fields)


def removal_options(
    before: Sequence[ObjectDefinition], after: Sequence[ObjectDefinition]
) -> tuple[frozenset[UUID], SchemaRemovals]:
    proposed = {item.key: item for item in after}
    fields = frozenset(
        field.id
        for item in before
        if item.key in proposed
        for field in item.fields
        if field.key not in {value.key for value in proposed[item.key].fields}
    )
    relations = frozenset(
        item.id
        for item in RelationGraph(before).declared()
        if item.source.key not in proposed
        or item.spec.key
        not in {value.key for value in proposed[item.source.key].relations}
    )
    return fields, SchemaRemovals(
        frozenset(item.id for item in before if item.key not in proposed),
        relations,
        active_fields=True,
    )
