"""SQLAlchemy table construction for registry and typed record storage."""

from collections.abc import Callable
from typing import cast
from uuid import UUID

from sqlalchemy import (
    ARRAY,
    JSON,
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    Connection,
    Date,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    MetaData,
    Numeric,
    String,
    Table,
    Text,
    UniqueConstraint,
    Uuid,
    false,
    inspect,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.sql.sqltypes import TypeEngine

from mp_crm.fields.catalogue import RELATION_TYPES
from mp_crm.orm.field_constraints import field_constraint
from mp_crm.records.errors import fail_definition
from mp_crm.records.index_definitions import (
    fail_index,
    has_relation_member,
    physical_index_name,
    storage_indexes,
)
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.naming import physical_table_name

POSTGRES_IDENTIFIER_MAX_BYTES = 63
PUBLICATION_SHA256_HEX_LENGTH = 64

SYSTEM_METADATA = MetaData()
objects_table = Table(
    "mp_registry_object",
    SYSTEM_METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column("key", String(63), unique=True, nullable=False),
    Column("title_field", String(63), nullable=False),
    Column("snapshot", Text, nullable=False),
    Column("untitled_counter", BigInteger, nullable=False, server_default="0"),
)
fields_table = Table(
    "mp_registry_field",
    SYSTEM_METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "object_id", Uuid[UUID], ForeignKey("mp_registry_object.id"), nullable=False
    ),
    Column("key", String(63), nullable=False),
    Column("type", String(32), nullable=False),
    Column("required", Boolean, nullable=False),
    Column("has_default", Boolean, nullable=False),
    Column("default_value", JSON, nullable=True),
)
record_number_counters = Table(
    "mp_record_number_counter",
    SYSTEM_METADATA,
    Column(
        "field_id",
        Uuid[UUID],
        ForeignKey(fields_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("last_value", BigInteger, nullable=False),
    Column("reserved_floor", BigInteger, nullable=False),
    Column("reserved_end", BigInteger, nullable=False),
    Column("last_backfill_value", BigInteger, nullable=False),
    CheckConstraint(
        "-1 <= reserved_floor AND reserved_floor <= last_backfill_value "
        "AND last_backfill_value <= reserved_end "
        "AND reserved_end <= last_value",
        name="ck_record_number_range",
    ),
)
generated_drafts = Table(
    "mp_record_generated_draft",
    SYSTEM_METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "object_id",
        Uuid[UUID],
        ForeignKey(objects_table.c.id, ondelete="CASCADE"),
        nullable=False,
    ),
    Column("actor_id", Uuid[UUID], nullable=False),
    Column("allocations", JSONB, nullable=False),
)
identity_table = Table(
    "record_identity",
    SYSTEM_METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "object_id", Uuid[UUID], ForeignKey("mp_registry_object.id"), nullable=False
    ),
    Column("version", Integer, nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("updated_at", DateTime(timezone=True), nullable=False),
    Column("deleted_at", DateTime(timezone=True)),
    Column("created_by_user_id", Uuid[UUID]),
    Column("updated_by_user_id", Uuid[UUID]),
    UniqueConstraint("object_id", "id", name="uq_record_identity_object_id_id"),
)
expression_revisions = Table(
    "mp_record_expression_revision",
    SYSTEM_METADATA,
    Column(
        "field_id",
        Uuid[UUID],
        ForeignKey(fields_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("revision", String(64), primary_key=True),
    Column("template", JSONB, nullable=False),
)
expression_states = Table(
    "mp_record_expression_state",
    SYSTEM_METADATA,
    Column(
        "record_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "field_id",
        Uuid[UUID],
        ForeignKey(fields_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("state", JSONB, nullable=False),
)
active_identity_order_index = Index(
    "ix_record_identity_active_order",
    identity_table.c.object_id,
    identity_table.c.created_at,
    identity_table.c.id,
    postgresql_where=identity_table.c.deleted_at.is_(None),
)
generated_fill_identity_order_index = Index(
    "ix_record_identity_generated_fill_order",
    identity_table.c.object_id,
    identity_table.c.created_at,
    identity_table.c.id,
)
trash_identity_expiry_index = Index(
    "ix_record_identity_trash_expiry",
    identity_table.c.deleted_at,
    identity_table.c.id,
    postgresql_where=identity_table.c.deleted_at.is_not(None),
)

crm_task_roots = Table(
    "mp_crm_task_root",
    SYSTEM_METADATA,
    Column(
        "record_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "task_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        nullable=False,
        unique=True,
    ),
    Column("object_key", String(63), nullable=False, index=True),
)

crm_task_root_backfill = Table(
    "mp_crm_task_root_backfill",
    SYSTEM_METADATA,
    Column("object_key", String(63), primary_key=True),
    Column("actor_id", Uuid[UUID]),
    Column("after_id", Uuid[UUID]),
)

task_board_lists = Table(
    "mp_task_board_list",
    SYSTEM_METADATA,
    Column("list_id", Uuid[UUID], primary_key=True),
    Column("allowed_type_ids", ARRAY(String(63))),
    Column("resource_ids", ARRAY(Uuid[UUID])),
    Column(
        "record_owner", Uuid[UUID], ForeignKey(identity_table.c.id, ondelete="CASCADE")
    ),
    Column("crm_owner", Uuid[UUID], ForeignKey(objects_table.c.id, ondelete="CASCADE")),
    CheckConstraint(
        " (record_owner IS NOT NULL AND record_owner = list_id AND crm_owner IS NULL)"
        " OR "
        "(crm_owner IS NOT NULL AND crm_owner = list_id AND record_owner IS NULL)",
        name="ck_task_board_owner",
    ),
    Column("revision", Integer, nullable=False),
    Column("default_child_type_id", String(63)),
    Column("crm_options", JSONB(none_as_null=True)),
    Column("auto_schedule_parents", Boolean, nullable=False, server_default=false()),
)
task_boards = Table(
    "mp_task_board",
    SYSTEM_METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "list_id",
        Uuid[UUID],
        ForeignKey(task_board_lists.c.list_id, ondelete="CASCADE"),
        nullable=False,
        index=True,
    ),
    Column("position", Integer, nullable=False),
    Column("definition", JSONB, nullable=False),
)
board_booking_sessions = Table(
    "mp_board_booking_session",
    SYSTEM_METADATA,
    Column(
        "task_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "booking_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        nullable=False,
        unique=True,
    ),
)

task_type_catalog = Table(
    "mp_task_type_catalog",
    SYSTEM_METADATA,
    Column("id", Integer, primary_key=True),
    Column("revision", Integer, nullable=False),
    Column("types", JSONB, nullable=False),
    CheckConstraint("id = 1", name="ck_task_type_catalog_singleton"),
)

task_repeat_occurrences = Table(
    "mp_task_repeat_occurrence",
    SYSTEM_METADATA,
    Column("series_id", Uuid[UUID], primary_key=True),
    Column("position", BigInteger, primary_key=True),
    Column(
        "task_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        nullable=False,
    ),
    Column("actor_id", Uuid[UUID], nullable=False),
    Column("revision", BigInteger, nullable=False),
    Column("rule", JSONB, nullable=False),
    Column("anchor_at", DateTime(timezone=True)),
    Column("slot_at", DateTime(timezone=True)),
    Column("active", Boolean, nullable=False),
    CheckConstraint("position > 0 AND revision > 0", name="ck_task_repeat_version"),
    CheckConstraint(
        "(anchor_at IS NULL) = (slot_at IS NULL)", name="ck_task_repeat_mode"
    ),
    CheckConstraint("anchor_at <= slot_at", name="ck_task_repeat_slot_order"),
)
Index(
    "ix_task_repeat_active_series",
    task_repeat_occurrences.c.series_id,
    unique=True,
    postgresql_where=task_repeat_occurrences.c.active,
)
Index(
    "ix_task_repeat_active_task",
    task_repeat_occurrences.c.task_id,
    unique=True,
    postgresql_where=task_repeat_occurrences.c.active,
)
Index("ix_task_repeat_task", task_repeat_occurrences.c.task_id)

task_workspace_order = Table(
    "mp_task_workspace_order",
    SYSTEM_METADATA,
    Column(
        "task_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("rank", BigInteger, nullable=False),
)

task_assignment_seen = Table(
    "mp_task_assignment_seen",
    SYSTEM_METADATA,
    Column(
        "task_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "assignee",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
)

task_list_locations = Table(
    "mp_task_list_location",
    SYSTEM_METADATA,
    Column(
        "task_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("kind", String(8), nullable=False),
    Column("crm_id", Uuid[UUID], ForeignKey(objects_table.c.id, ondelete="CASCADE")),
    CheckConstraint(
        "kind IN ('inbox', 'list', 'crm') AND (kind = 'crm') = (crm_id IS NOT NULL)",
        name="ck_task_list_location",
    ),
)

task_reminders = Table(
    "mp_task_reminder",
    SYSTEM_METADATA,
    Column(
        "task_id",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column(
        "recipient",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        primary_key=True,
    ),
    Column("revision", Uuid[UUID], nullable=False),
    Column("rules", JSONB, nullable=False),
)

user_notifications = Table(
    "mp_user_notification",
    SYSTEM_METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "recipient",
        Uuid[UUID],
        ForeignKey(identity_table.c.id, ondelete="CASCADE"),
        nullable=False,
    ),
    Column("kind", String(63), nullable=False),
    Column("delivery_key", String(128), nullable=False),
    Column("created_at", DateTime(timezone=True), nullable=False),
    Column("read_at", DateTime(timezone=True)),
    Column("dismissed_at", DateTime(timezone=True)),
    Column("payload", JSONB, nullable=False),
    UniqueConstraint(
        "recipient", "kind", "delivery_key", name="uq_user_notification_delivery"
    ),
)
Index(
    "ix_user_notification_recent",
    user_notifications.c.recipient,
    user_notifications.c.created_at.desc(),
    user_notifications.c.id.desc(),
    postgresql_where=user_notifications.c.dismissed_at.is_(None),
)


PUBLICATION_METADATA = MetaData()
publication_table = Table(
    "mp_registry_publication",
    PUBLICATION_METADATA,
    Column("singleton", Boolean, primary_key=True),
    Column("format_version", Integer, nullable=False),
    Column("generation", BigInteger, nullable=False),
    Column("source_revision", String(64), nullable=False),
    Column("identity_revision", String(64), nullable=False),
    CheckConstraint("singleton = true", name="ck_registry_publication_singleton"),
    CheckConstraint("format_version = 1", name="ck_registry_publication_format"),
    CheckConstraint("generation > 0", name="ck_registry_publication_generation"),
    CheckConstraint(
        "source_revision ~ '^[0-9a-f]{64}$'", name="ck_registry_publication_source"
    ),
    CheckConstraint(
        "identity_revision ~ '^[0-9a-f]{64}$'", name="ck_registry_publication_identity"
    ),
)


def ensure_publication_storage(connection: Connection) -> None:
    """Explicit publication/upgrade DDL; never used by ordinary Registry reads."""
    inspector = inspect(connection)
    if not inspector.has_table(publication_table.name):
        publication_table.create(connection)
        return
    columns = {
        item["name"]: item for item in inspector.get_columns(publication_table.name)
    }
    if set(columns) != set(publication_table.c.keys()):
        fail_definition("Unexpected applied publication marker columns")
    valid = (
        isinstance(columns["singleton"]["type"], Boolean)
        and isinstance(columns["format_version"]["type"], Integer)
        and not isinstance(columns["format_version"]["type"], BigInteger)
        and isinstance(columns["generation"]["type"], BigInteger)
        and not any(item["nullable"] for item in columns.values())
    )
    for name in ("source_revision", "identity_revision"):
        reflected = columns[name]["type"]
        valid = valid and (
            isinstance(reflected, String)
            and reflected.length == PUBLICATION_SHA256_HEX_LENGTH
        )
    primary = inspector.get_pk_constraint(publication_table.name)["constrained_columns"]
    constraints = {
        item["name"] for item in inspector.get_check_constraints(publication_table.name)
    }
    expected = {
        item.name
        for item in publication_table.constraints
        if isinstance(item, CheckConstraint)
    }
    if not valid or primary != ["singleton"] or constraints != expected:
        fail_definition("Incompatible applied publication marker storage")


# Each field owns a fresh type instance, including ARRAY's element type. Keep
# factories rather than preconstructing every unused type for each column.
_COLUMN_TYPE_FACTORIES: dict[str, Callable[[], object]] = {
    "short_text": lambda: String(500),
    "uuid": lambda: String(36),
    "auto_number": lambda: String(500),
    "expression": lambda: String(500),
    "long_text": Text,
    "rich_text": JSONB,
    "image": JSONB,
    "attachments": lambda: ARRAY(Text(), dimensions=1, as_tuple=True),
    "integer": BigInteger,
    "decimal": Numeric,
    "currency": Numeric,
    "duration": BigInteger,
    "enum": Text,
    "url": Text,
    "email": Text,
    "phone": Text,
    "multi_email": lambda: ARRAY(Text(), dimensions=1, as_tuple=True),
    "multi_phone": lambda: ARRAY(Text(), dimensions=1, as_tuple=True),
    "multi_enum": lambda: ARRAY(Text(), dimensions=1, as_tuple=True),
    "multi_url": lambda: ARRAY(Text(), dimensions=1, as_tuple=True),
    "string_array": lambda: ARRAY(Text(), dimensions=1, as_tuple=True),
    "boolean": Boolean,
    "date": Date,
    "datetime": lambda: DateTime(timezone=True),
}


def column_type(field_type: str) -> TypeEngine[object]:
    """Construct only the accepted metadata type's native PostgreSQL column."""
    return cast("TypeEngine[object]", _COLUMN_TYPE_FACTORIES[field_type]())


def record_table(
    definition: ObjectDefinition, metadata: MetaData | None = None
) -> Table:
    """Build, without executing DDL, the typed table for one applied object."""
    table_metadata = metadata if metadata is not None else MetaData()
    columns: list[Column[UUID] | Column[object]] = [
        Column(
            "record_id", Uuid[UUID], ForeignKey(identity_table.c.id), primary_key=True
        )
    ]
    columns.extend(
        Column(
            field.key,
            column_type(field.value_type),
            nullable=(
                definition.persistence == "physical"
                or field.archived
                or not field.required
            ),
        )
        for field in definition.fields
        if field.type not in {"relation", "relation_many"}
    )
    table = Table(physical_table_name(definition), table_metadata, *columns, quote=True)
    for field in definition.fields:
        if field.type not in RELATION_TYPES and not field.computed:
            constraint = field_constraint(table, field)
            if constraint is not None:
                table.append_constraint(constraint)
    for index in storage_indexes(definition):
        name = physical_index_name(definition.key, index.key)
        if len(name.encode("utf-8")) > POSTGRES_IDENTIFIER_MAX_BYTES:
            fail_index(
                "indexPhysicalNameLength",
                "The object and index keys for {0} exceed the combined PostgreSQL "
                "identifier limit of 63 bytes.",
                index.fields,
            )
        if has_relation_member(definition, index):
            continue
        indexed_columns = tuple(table.c[key] for key in index.fields)
        if index.method == "gin_trgm":
            Index(
                name,
                *indexed_columns,
                postgresql_using="gin",
                postgresql_ops=dict.fromkeys(index.fields, "public.gin_trgm_ops"),
            )
        else:
            Index(name, *indexed_columns, unique=index.unique)
    return table
