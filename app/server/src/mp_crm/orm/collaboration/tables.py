"""Service-owned contributions use typed polymorphic record-identity foreign keys."""

from uuid import UUID

from sqlalchemy import (
    BigInteger,
    Column,
    DateTime,
    ForeignKeyConstraint,
    Identity,
    Index,
    MetaData,
    String,
    Table,
    Text,
    Uuid,
    func,
)
from sqlalchemy.dialects.postgresql import ARRAY, JSONB

from mp_crm.records.storage import identity_table, objects_table

METADATA = MetaData()
blob_deletions = Table(
    "mp_blob_deletion",
    METADATA,
    Column("backend", String(64), primary_key=True),
    Column("blob_key", String(100), primary_key=True),
    Column(
        "retry_at", DateTime(timezone=True), nullable=False, server_default=func.now()
    ),
)


def parent_columns(*, required: bool = True) -> tuple[Column[UUID], Column[UUID]]:
    return (
        Column("object_id", Uuid[UUID], nullable=False),
        Column("record_id", Uuid[UUID], nullable=not required),
    )


def parent_constraint(name: str) -> ForeignKeyConstraint:
    return ForeignKeyConstraint(
        ["object_id", "record_id"],
        [identity_table.c.object_id, identity_table.c.id],
        name=name,
        ondelete="CASCADE",
    )


attachments = Table(
    "mp_attachment",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    *parent_columns(required=False),
    Column("field_key", String(63)),
    Column("author_id", Uuid[UUID], nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("filename", Text, nullable=False),
    Column("size", BigInteger, nullable=False),
    Column("checksum", String(64), nullable=False),
    Column("backend", String(64), nullable=False),
    Column("blob_key", String(100), nullable=False, unique=True),
    parent_constraint("mp_attachment_parent"),
    ForeignKeyConstraint(["object_id"], [objects_table.c.id]),
)
comments = Table(
    "mp_record_comment",
    METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    *parent_columns(),
    Column("author_id", Uuid[UUID], nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("body", JSONB, nullable=False),
    Column("reply_to", Uuid[UUID]),
    Column("attachments", ARRAY(Uuid[UUID], as_tuple=True), nullable=False),
    parent_constraint("mp_comment_parent"),
)
feed = Table(
    "mp_record_feed",
    METADATA,
    Column("sequence", BigInteger, Identity(), primary_key=True),
    *parent_columns(),
    Column("author_id", Uuid[UUID]),
    Column(
        "created_at",
        DateTime(timezone=True),
        nullable=False,
        server_default=func.clock_timestamp(),
    ),
    Column("event_type", String(96), nullable=False),
    Column("changes", JSONB, nullable=False),
    parent_constraint("mp_feed_parent"),
)
for table in (attachments, comments, feed):
    Index(
        f"ix_{table.name}_parent",
        table.c.object_id,
        table.c.record_id,
        table.c.created_at,
    )

favorites = Table(
    "mp_record_favorite",
    METADATA,
    Column("recipient", Uuid[UUID], primary_key=True),
    Column("object_id", Uuid[UUID], primary_key=True),
    Column("record_id", Uuid[UUID], primary_key=True),
    parent_constraint("mp_favorite_parent"),
    ForeignKeyConstraint(["recipient"], [identity_table.c.id], ondelete="CASCADE"),
)
Index("ix_mp_favorite_record", favorites.c.object_id, favorites.c.record_id)
