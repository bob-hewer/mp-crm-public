"""Private credential tables reference a metadata-generated User table."""

from sqlalchemy import (
    Column,
    DateTime,
    ForeignKey,
    Integer,
    MetaData,
    Table,
    Text,
    Uuid,
)

IDENTITY_REVISION = 2
ADMINISTRATION_LOCK = 710920260909
SCHEMA_LOCK = 710920260910


def identity_tables(user_table: Table) -> tuple[Table, Table]:
    """The User table is supplied by the common metadata mapper, never redeclared."""
    metadata = MetaData()
    marker = Table(
        "mp_identity_schema",
        metadata,
        Column("revision", Integer, primary_key=True, autoincrement=False),
    )
    credentials = Table(
        "auth_credential",
        metadata,
        Column(
            "user_id",
            Uuid(as_uuid=True),
            ForeignKey(user_table.c.record_id, ondelete="RESTRICT"),
            primary_key=True,
        ),
        Column("password_hash", Text, nullable=False),
        Column("changed_at", DateTime(timezone=True), nullable=False),
    )
    return marker, credentials
