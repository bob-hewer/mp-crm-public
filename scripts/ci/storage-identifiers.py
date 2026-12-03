"""Resolve installation-specific names from the candidate's registry and DDL owners."""

import asyncio
import json

from sqlalchemy import CheckConstraint, text

from mp_crm.bootstrap.container import create_container
from mp_crm.core.config import load_settings
from mp_crm.orm import Database
from mp_crm.orm.field_constraints import constraint_name
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.registry import Registry
from mp_crm.relations.graph import RelationGraph


async def main():
    names = {}
    context_checks = {}
    container = create_container(load_settings())
    try:
        database = await container.get(Database)
        registry = await container.get(Registry)
        async with database.engine.begin() as connection:
            definitions = await registry.all(connection)
            for obj in definitions:
                for field in obj.fields:
                    names[constraint_name(field)] = f"field:{obj.key}.{field.key}"
            for relation in RelationGraph(definitions).declared():
                table = relation_table(relation)
                key = f"relation:{relation.source.key}.{relation.spec.key}"
                names[table.name] = key
                for prefix in ("trg_rel_required", "mp_rel_required"):
                    for side in ("source", "target"):
                        names[f"{prefix}_{relation.id.hex[:20]}_{side}"] = (
                            f"{prefix}:{key}:{side}"
                        )
                for item in (*table.constraints, *table.indexes):
                    if item.name:
                        names[item.name] = item.name.replace(relation.id.hex, key)
                    if relation.spec.task_contexts and isinstance(
                        item, CheckConstraint
                    ):
                        # Let Postgres deparse the owner's expected CHECK exactly
                        # as it deparses the installed constraint. User-defined CRM
                        # objects legitimately change the permitted target set.
                        expression = item.sqltext.compile(
                            dialect=connection.dialect,
                            compile_kwargs={
                                "literal_binds": True,
                                "include_table": False,
                            },
                        )
                        await connection.exec_driver_sql(
                            "CREATE TEMP TABLE expected_task_context_check "
                            f"(target_object_id uuid, CHECK ({expression})) ON COMMIT DROP"
                        )
                        expected = await connection.scalar(
                            text(
                                "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
                                "WHERE conrelid = 'pg_temp.expected_task_context_check'::regclass"
                            )
                        )
                        context_checks[f"{table.name}.{item.name}"] = expected
    finally:
        await container.close()
    print(json.dumps({"names": names, "contextChecks": context_checks}))


asyncio.run(main())
