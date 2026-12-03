"""Per-relation typed edges with database-enforced cardinalities."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Column,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    MetaData,
    Table,
    UniqueConstraint,
    Uuid,
)
from sqlalchemy.dialects.postgresql import JSONB

from mp_crm.records.storage import identity_table, record_table

if TYPE_CHECKING:
    from mp_crm.relations.models import RelationDefinition


def relation_table_name(definition: RelationDefinition) -> str:
    source = re.sub(r"(?<!^)(?=[A-Z])", "_", definition.source.key).lower()[:24]
    key = re.sub(r"(?<!^)(?=[A-Z])", "_", definition.spec.key).lower()[:22]
    return f"rel_{source}_{key}_{definition.id.hex[:10]}"


def _task_edge_fields(table: Table, definition: RelationDefinition) -> None:
    if definition.source.key == "Task" and definition.spec.key == "lists":
        table.append_column(Column("manual_rank", BigInteger))
    if definition.source.key == "Task" and definition.spec.key == "predecessors":
        table.append_column(Column("transition_rules", JSONB))


def relation_query_table(definition: RelationDefinition) -> Table:
    """Query descriptor: DDL constraints and referenced record schemas are unused."""
    table = Table(
        relation_table_name(definition),
        MetaData(),
        Column("source_id", Uuid(as_uuid=True), primary_key=True),
        Column("target_id", Uuid(as_uuid=True), primary_key=True),
    )
    if definition.spec.polymorphic:
        table.append_column(
            Column("target_object_id", Uuid(as_uuid=True), primary_key=True)
        )
    _task_edge_fields(table, definition)
    return table


def relation_table(definition: RelationDefinition) -> Table:
    metadata = MetaData()
    name = relation_table_name(definition)
    source = record_table(definition.source)
    table = Table(
        name,
        metadata,
        Column(
            "source_id",
            Uuid(as_uuid=True),
            ForeignKey(source.c.record_id, ondelete="RESTRICT"),
            primary_key=True,
        ),
        Column("target_id", Uuid(as_uuid=True), primary_key=True),
    )
    if definition.spec.polymorphic:
        table.append_column(
            Column("target_object_id", Uuid(as_uuid=True), primary_key=True)
        )
        table.append_constraint(
            ForeignKeyConstraint(
                [table.c.target_object_id, table.c.target_id],
                [identity_table.c.object_id, identity_table.c.id],
                ondelete="RESTRICT",
                name=f"fk_{definition.id.hex}_target",
            )
        )
        table.append_constraint(
            CheckConstraint(
                table.c.target_object_id.in_([item.id for item in definition.targets]),
                name=f"ck_{definition.id.hex}_allowlist",
            )
        )
    else:
        target = record_table(definition.targets[0])
        table.append_constraint(
            ForeignKeyConstraint(
                [table.c.target_id],
                [target.c.record_id],
                ondelete="RESTRICT",
                name=f"fk_{definition.id.hex}_target",
            )
        )
    if not definition.spec.source_many:
        table.append_constraint(
            UniqueConstraint("source_id", name=f"uq_{definition.id.hex}_source")
        )
    if not definition.spec.target_many:
        table.append_constraint(
            UniqueConstraint("target_id", name=f"uq_{definition.id.hex}_target")
        )
    target_columns = [table.c.target_id, table.c.source_id]
    if "target_object_id" in table.c:
        target_columns.insert(0, table.c.target_object_id)
    Index(f"ix_{definition.id.hex}_reverse", *target_columns)
    _task_edge_fields(table, definition)
    if "manual_rank" in table.c:
        Index(f"uq_{definition.id.hex}_task_list", table.c.source_id, unique=True)
    return table
