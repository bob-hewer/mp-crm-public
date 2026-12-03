"""Internal resources and view positions; entity data stays in generic records."""

from __future__ import annotations

from uuid import UUID

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    MetaData,
    String,
    Table,
    Text,
    Uuid,
)

from mp_crm.records.storage import fields_table, identity_table, objects_table

METADATA = MetaData()
REVISION = 5
LOCK = 71092026091594
marker = Table(
    "mp_presentation_schema",
    METADATA,
    Column("singleton", Integer, primary_key=True),
    Column("revision", Integer, nullable=False),
    CheckConstraint("singleton = 1", name="ck_mp_presentation_singleton"),
)
layouts = Table(
    "mp_layout_document",
    METADATA,
    Column("object_id", Uuid[UUID], ForeignKey(objects_table.c.id), primary_key=True),
    Column("kind", String(16), primary_key=True),
    Column("source_json", Text, nullable=False),
    CheckConstraint(
        "kind IN ('create','detail','compact','mobile_create',"
        "'mobile_detail','list','kanban')",
        name="ck_mp_layout_kind",
    ),
)
preferences = Table(
    "mp_user_preference",
    METADATA,
    Column("user_id", Uuid[UUID], ForeignKey(identity_table.c.id), primary_key=True),
    Column("version", Integer, nullable=False),
    Column("values_json", Text, nullable=False),
    Column("updated_at", DateTime(timezone=True), nullable=False),
    CheckConstraint("version > 0", name="ck_mp_preference_version"),
)
positions = Table(
    "mp_kanban_position",
    METADATA,
    Column("object_id", Uuid[UUID], primary_key=True),
    Column(
        "status_field_id", Uuid[UUID], ForeignKey(fields_table.c.id), primary_key=True
    ),
    Column("record_id", Uuid[UUID], primary_key=True),
    Column("column_key", String(128), nullable=False),
    Column("rank_value", BigInteger, nullable=False),
    ForeignKeyConstraint(
        ["object_id", "record_id"], [identity_table.c.object_id, identity_table.c.id]
    ),
    CheckConstraint("rank_value > 0", name="ck_mp_kanban_rank"),
)
boards = Table(
    "mp_kanban_board",
    METADATA,
    Column("object_id", Uuid[UUID], ForeignKey(objects_table.c.id), primary_key=True),
    Column(
        "status_field_id",
        Uuid[UUID],
        ForeignKey(fields_table.c.id),
        primary_key=True,
    ),
    Column("revision", BigInteger, nullable=False),
    CheckConstraint("revision > 0", name="ck_mp_kanban_board_revision"),
)

presets = Table(
    "mp_filter_preset",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("object_id", Uuid[UUID], ForeignKey(objects_table.c.id), nullable=False),
    Column("owner_id", Uuid[UUID], ForeignKey(identity_table.c.id), nullable=False),
    Column("name", String(120), nullable=False),
    Column("conditions", Text, nullable=False),
    Column("shared", Boolean, nullable=False),
    Column("incremental", Boolean, nullable=False),
    Column("version", Integer, nullable=False),
    Index("ix_mp_filter_preset_catalog", "object_id", "shared", "owner_id"),
)
favorites = Table(
    "mp_filter_favorite",
    METADATA,
    Column(
        "preset_id",
        Uuid[UUID],
        ForeignKey(presets.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("user_id", Uuid[UUID], ForeignKey(identity_table.c.id), primary_key=True),
)
