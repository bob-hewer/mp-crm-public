"""Remove only explicitly planned metadata storage inside publication transaction."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import delete, text

from mp_crm.orm.presentation.tables import boards, layouts, positions
from mp_crm.orm.relations.schema import drop_relation
from mp_crm.orm.system_publication import has_system_capability
from mp_crm.records.storage import (
    fields_table,
    identity_table,
    objects_table,
    record_table,
)
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.schema_plan import SchemaPlan


async def apply_removals(connection: AsyncConnection, plan: SchemaPlan) -> None:
    remaining = {item.id for item in RelationGraph(plan.candidates).declared()}
    for relation in RelationGraph(plan.existing).declared():
        if relation.id not in remaining:
            await connection.run_sync(drop_relation, relation)
    field_ids = [field.id for change in plan.changes for field in change.deletions]
    if field_ids:
        for table in (positions, boards):
            await connection.execute(
                delete(table).where(table.c.status_field_id.in_(field_ids))
            )
    for definition in plan.removed:
        for table in (positions, boards, layouts):
            await connection.execute(
                delete(table).where(table.c.object_id == definition.id)
            )
        await connection.run_sync(record_table(definition).drop)
        if await connection.run_sync(has_system_capability):
            await connection.execute(
                text("SELECT mp_publish_delete_identity(:target)"),
                {"target": definition.id},
            )
        else:
            await connection.execute(
                delete(identity_table).where(
                    identity_table.c.object_id == definition.id
                )
            )
        await connection.execute(
            delete(fields_table).where(fields_table.c.object_id == definition.id)
        )
        await connection.execute(
            delete(objects_table).where(objects_table.c.id == definition.id)
        )
