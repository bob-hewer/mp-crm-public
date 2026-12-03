"""Pipeline service storage. Installed explicitly with the shared schema upgrade."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import (
    Column,
    Connection,
    DateTime,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    inspect,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID

from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

METADATA = MetaData()
configuration = Table(
    "mp_pipeline_configuration",
    METADATA,
    Column("object_key", String(63), primary_key=True),
    Column("revision", Integer, nullable=False),
    Column("definition", JSONB, nullable=False),
)
history = Table(
    "mp_pipeline_history",
    METADATA,
    Column("id", UUID(as_uuid=True), primary_key=True),
    Column("object_key", String(63), nullable=False),
    Column("record_id", UUID(as_uuid=True), nullable=False),
    Column("pipeline_id", UUID(as_uuid=True), nullable=False),
    Column("from_stage_id", UUID(as_uuid=True), nullable=True),
    Column("to_stage_id", UUID(as_uuid=True), nullable=False),
    Column("transition_id", UUID(as_uuid=True), nullable=True),
    Column("entered_at", DateTime(timezone=True), nullable=False),
    Column("duration_seconds", Integer, nullable=False),
    Column("actor_id", UUID(as_uuid=True), nullable=True),
    Column("source", String(20), nullable=False),
)
Index(
    "ix_pipeline_history_record",
    history.c.object_key,
    history.c.record_id,
    history.c.entered_at,
)


def _columns(connection: Connection, table: Table) -> set[str]:
    return {item["name"] for item in inspect(connection).get_columns(table.name)}


async def install_pipelines(connection: AsyncConnection) -> None:
    names = set(await connection.run_sync(lambda sync: inspect(sync).get_table_names()))
    present = names & set(METADATA.tables)
    if present and present != set(METADATA.tables):
        fail_definition("Partial pipeline storage requires explicit repair")
    if present:
        for table in METADATA.sorted_tables:
            columns = await connection.run_sync(_columns, table)
            if columns != set(table.c.keys()):
                fail_definition("Incompatible pipeline service storage")
        return
    await connection.run_sync(METADATA.create_all)
