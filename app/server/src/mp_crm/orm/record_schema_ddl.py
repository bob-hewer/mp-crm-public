"""Native schema evolution; callers own the publication lock and transaction."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import CheckConstraint, Column, func, inspect, or_, select, text, update
from sqlalchemy.schema import AddConstraint, CreateColumn, DropConstraint

from mp_crm.fields.catalogue import ARRAY_TYPES, RELATION_TYPES
from mp_crm.orm.field_constraints import constraint_name, field_constraint
from mp_crm.orm.system_publication import (
    evolve_system_record_table,
    needs_system_capability,
)
from mp_crm.records.codec import decode
from mp_crm.records.errors import fail_definition
from mp_crm.records.index_definitions import native_indexes, physical_index_name
from mp_crm.records.storage import (
    POSTGRES_IDENTIFIER_MAX_BYTES,
    active_identity_order_index,
    column_type,
    generated_fill_identity_order_index,
    identity_table,
    objects_table,
    physical_table_name,
    record_table,
    trash_identity_expiry_index,
)
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from sqlalchemy import Table


if TYPE_CHECKING:
    from sqlalchemy import Connection

    from mp_crm.records.models import FieldDefinition, ObjectDefinition, ScalarValue
    from mp_crm.records.schema_change import SchemaChange


def table_names(connection: Connection) -> set[str]:
    return set(inspect(connection).get_table_names())


def ensure_task_board_owners(connection: Connection) -> None:
    """Preserve record cascade and let CRM object definitions own task boards."""
    columns = inspect(connection).get_columns("mp_task_board_list")
    if not any(column["name"] == "default_child_type_id" for column in columns):
        connection.exec_driver_sql(
            "ALTER TABLE mp_task_board_list "
            "ADD COLUMN default_child_type_id varchar(63)"
        )
    if not any(column["name"] == "crm_options" for column in columns):
        connection.exec_driver_sql(
            "ALTER TABLE mp_task_board_list ADD COLUMN crm_options jsonb"
        )
    if not any(column["name"] == "auto_schedule_parents" for column in columns):
        connection.exec_driver_sql(
            "ALTER TABLE mp_task_board_list ADD COLUMN auto_schedule_parents "
            "boolean NOT NULL DEFAULT false"
        )
    if not any(column["name"] == "resource_ids" for column in columns):
        connection.exec_driver_sql(
            "ALTER TABLE mp_task_board_list ADD COLUMN resource_ids uuid[]"
        )
    if not any(column["name"] == "allowed_type_ids" for column in columns):
        connection.exec_driver_sql(
            "ALTER TABLE mp_task_board_list ADD COLUMN allowed_type_ids varchar(63)[]"
        )
    if any(column["name"] == "record_owner" for column in columns):
        return
    connection.exec_driver_sql(
        "ALTER TABLE mp_task_board_list "
        "ADD COLUMN record_owner uuid REFERENCES record_identity(id) "
        "ON DELETE CASCADE, "
        "ADD COLUMN crm_owner uuid REFERENCES mp_registry_object(id) ON DELETE CASCADE"
    )
    connection.exec_driver_sql("UPDATE mp_task_board_list SET record_owner = list_id")
    connection.exec_driver_sql(
        "ALTER TABLE mp_task_board_list "
        "DROP CONSTRAINT mp_task_board_list_list_id_fkey, "
        "ADD CONSTRAINT ck_task_board_owner CHECK ("
        " (record_owner IS NOT NULL AND record_owner = list_id AND crm_owner IS NULL)"
        " OR "
        "(crm_owner IS NOT NULL AND crm_owner = list_id AND record_owner IS NULL))"
    )


def ensure_identity_actor_columns(connection: Connection) -> None:
    """Apply the additive identity attribution migration for existing installs."""
    names = {
        item["name"] for item in inspect(connection).get_columns(identity_table.name)
    }
    for key in ("created_by_user_id", "updated_by_user_id"):
        if key in names:
            continue
        column = identity_table.c[key]
        fragment = str(CreateColumn(column).compile(dialect=connection.dialect))
        table_name = connection.dialect.identifier_preparer.format_table(identity_table)
        connection.exec_driver_sql(
            "ALTER TABLE " + table_name + " ADD COLUMN " + fragment
        )


def ensure_identity_query_index(connection: Connection) -> None:
    """Install on existing tables inside the publisher's locked transaction."""
    # Ordinary CREATE INDEX keeps the publication atomic and takes a table SHARE
    # lock until commit. It is an explicit additive upgrade, never a read-path DDL.
    active_identity_order_index.create(connection, checkfirst=True)
    generated_fill_identity_order_index.create(connection, checkfirst=True)
    trash_identity_expiry_index.create(connection, checkfirst=True)


def ensure_untitled_counter(connection: Connection) -> None:
    """Add the object-owned saved-name counter without republishing metadata."""
    names = {
        item["name"] for item in inspect(connection).get_columns(objects_table.name)
    }
    if "untitled_counter" not in names:
        column = objects_table.c.untitled_counter
        fragment = str(CreateColumn(column).compile(dialect=connection.dialect))
        table_name = connection.dialect.identifier_preparer.format_table(objects_table)
        connection.exec_driver_sql(
            "ALTER TABLE " + table_name + " ADD COLUMN " + fragment
        )


def ensure_trigram_extension(connection: Connection) -> None:
    """Install the requested index dependency atomically; reuse only public."""
    namespace = connection.scalar(
        text(
            "SELECT n.nspname FROM pg_extension e "
            "JOIN pg_namespace n ON n.oid = e.extnamespace "
            "WHERE e.extname = 'pg_trgm'"
        )
    )
    if namespace is None:
        # This requires database CREATE permission. Reusing an installed extension
        # only reads its namespace; it never relocates or drops another owner.
        connection.exec_driver_sql("CREATE EXTENSION pg_trgm WITH SCHEMA public")
    elif namespace != "public":
        fail_definition("pg_trgm must be installed in public for trigram indexes")


def create_record_table(connection: Connection, definition: ObjectDefinition) -> None:
    if (
        len(physical_table_name(definition).encode("utf-8"))
        > POSTGRES_IDENTIFIER_MAX_BYTES
    ):
        fail_definition("Physical table name exceeds PostgreSQL identifier length")
    record_table(definition).create(connection, checkfirst=False)


def evolve_record_table(  # noqa: C901 - ordered DDL transition guard
    connection: Connection, change: SchemaChange
) -> None:
    """Add nullable first, backfill once, then tighten validated constraints."""
    if needs_system_capability(connection, change.definition):
        evolve_system_record_table(connection, change)
        return
    before = record_table(change.before)
    after = record_table(change.definition)
    old_indexes = {str(index.name): index for index in before.indexes}
    for definition in native_indexes(change.before, change.removed_indexes):
        old_indexes[physical_index_name(change.before.key, definition.key)].drop(
            connection
        )
    for retype in change.expression_retypes:
        preparer = connection.dialect.identifier_preparer
        table = preparer.format_table(before)
        old = preparer.quote(retype.before.key)
        archive = preparer.quote(retype.archive.key)
        connection.exec_driver_sql(
            f"ALTER TABLE {table} RENAME COLUMN {old} TO {archive}"
        )
    for field in change.deletions:
        if field.type in RELATION_TYPES:
            continue
        preparer = connection.dialect.identifier_preparer
        table_name = preparer.format_table(before)
        column_name = preparer.quote(field.key)
        connection.exec_driver_sql(
            "ALTER TABLE " + table_name + " DROP COLUMN " + column_name
        )
    for field_change in change.updates:
        if (
            field_change.before.virtual
            and field_change.before.value_type != field_change.after.value_type
        ):
            preparer = connection.dialect.identifier_preparer
            table_name = preparer.format_table(before)
            column_name = preparer.quote(field_change.before.key)
            connection.exec_driver_sql(
                "ALTER TABLE " + table_name + " DROP COLUMN " + column_name
            )
            _add_nullable_column(connection, after, field_change.after)
    for field in change.additions:
        if field.type not in RELATION_TYPES:
            _add_nullable_column(connection, after, field)
    physical = change.definition.persistence == "physical"
    if physical:
        _normalize_two_state_columns(connection, after, change)
    else:
        _backfill_defaults(connection, after, change)
    _apply_constraints_and_indexes(connection, after, change, physical=physical)
    # Physical fields enforce business requiredness at the command boundary.
    # Complete table DDL before the backfill queues deferred relation triggers.
    if physical:
        _backfill_defaults(connection, after, change)


def _apply_constraints_and_indexes(
    connection: Connection, after: Table, change: SchemaChange, *, physical: bool
) -> None:
    affected = (
        *change.additions,
        *(item.after for item in change.updates),
        *(item.archive for item in change.expression_retypes),
    )
    for field in affected:
        if field.type not in RELATION_TYPES:
            _replace_field_constraints(
                connection,
                after,
                field,
                physical=physical,
            )
    new_indexes = {str(index.name): index for index in after.indexes}
    for definition in native_indexes(change.definition, change.added_indexes):
        new_indexes[physical_index_name(change.definition.key, definition.key)].create(
            connection
        )


def _normalize_two_state_columns(
    connection: Connection, table: Table, change: SchemaChange
) -> None:
    """Normalize legacy NULLs in DDL before installing validated boolean checks."""
    defaults = {
        item.after.key: item.boolean_null_default
        for item in change.updates
        if item.boolean_null_default is not None
    }
    if not defaults:
        return
    affected = select(table.c.record_id).where(
        or_(*(table.c[key].is_(None) for key in defaults))
    )
    if not connection.scalar(select(affected.exists())):
        return
    # The ordinary post-DDL backfill fences all rows on an addition, or rows
    # with NULLs in its remaining transitions. Fence the other changed rows here.
    additions, transitions = _default_values(change)
    if not additions:
        for key in transitions.keys() - defaults.keys():
            affected = affected.where(table.c[key].is_not(None))
        connection.execute(
            update(identity_table)
            .where(
                identity_table.c.object_id == change.definition.id,
                identity_table.c.id.in_(affected),
            )
            .values(version=identity_table.c.version + 1, updated_at=func.now())
        )
    # One native rewrite covers every tightened column without queuing owner
    # UPDATE triggers ahead of the remaining ALTER TABLE statements.
    preparer = connection.dialect.identifier_preparer
    clauses: list[str] = []
    for key, value in defaults.items():
        column = preparer.quote(key)
        boolean = "TRUE" if value else "FALSE"
        clauses.append(
            f"ALTER COLUMN {column} TYPE boolean USING coalesce({column}, {boolean})"
        )
    connection.exec_driver_sql(
        "ALTER TABLE " + preparer.format_table(table) + " " + ", ".join(clauses)
    )


def _default_values(
    change: SchemaChange,
) -> tuple[dict[str, ScalarValue], dict[str, ScalarValue]]:
    additions = {
        field.key: decode(field, field.default)
        for field in change.additions
        if field.type not in RELATION_TYPES
        and field.has_default
        and field.default is not None
    }
    transitions = {
        item.after.key: item.boolean_null_default
        for item in change.updates
        if item.boolean_null_default is not None
    } | {
        item.after.key: decode(item.after, item.after.default)
        for item in change.updates
        if item.restore_factory_default or item.pipeline_initial_default
    }
    return additions, transitions


def _backfill_defaults(
    connection: Connection, table: Table, change: SchemaChange
) -> None:
    additions, transitions = _default_values(change)
    if not additions and not transitions:
        return
    # Existing defaults never overwrite filled values. Boolean normalization and
    # factory restoration fill nulls; each changed record is fenced exactly once.
    values: dict[str, object] = {
        **additions,
        **{
            key: func.coalesce(table.c[key], value)
            for key, value in transitions.items()
        },
    }
    statement = update(table).values(values)
    if not additions:
        statement = statement.where(
            or_(*(table.c[key].is_(None) for key in transitions))
        )
    filled = statement.returning(table.c.record_id).cte("default_backfill")
    connection.execute(
        update(identity_table)
        .where(
            identity_table.c.object_id == change.definition.id,
            identity_table.c.id.in_(select(filled.c.record_id)),
        )
        .values(version=identity_table.c.version + 1, updated_at=func.now())
    )


def _add_nullable_column(
    connection: Connection, table: Table, field: FieldDefinition
) -> None:
    # SQLAlchemy emits both the identifier and type. No source or record value
    # is concatenated into SQL; values are used only in parameterized UPDATEs.
    # PostgreSQL can install a constant default for existing rows without a
    # table rewrite. Remove the DDL default so future writes use CRM metadata.
    two_state = (
        field.type == "boolean"
        and field.config.get("nullable") is False
        and isinstance(field.default, bool)
    )
    default = text("TRUE" if field.default else "FALSE") if two_state else None
    column = Column(
        field.key, column_type(field.value_type), nullable=True, server_default=default
    )
    fragment = str(CreateColumn(column).compile(dialect=connection.dialect))
    name = connection.dialect.identifier_preparer.format_table(table)
    connection.exec_driver_sql("ALTER TABLE " + name + " ADD COLUMN " + fragment)
    if two_state:
        key = connection.dialect.identifier_preparer.quote(field.key)
        connection.exec_driver_sql(
            "ALTER TABLE " + name + " ALTER COLUMN " + key + " DROP DEFAULT"
        )


def _replace_field_constraints(
    connection: Connection, table: Table, field: FieldDefinition, *, physical: bool
) -> None:
    name = constraint_name(field)
    checks = {
        item["name"] for item in inspect(connection).get_check_constraints(table.name)
    }
    if name in checks:
        old = CheckConstraint("true", name=name)
        table.append_constraint(old)
        connection.execute(DropConstraint(old))
        table.constraints.remove(old)
    compiled = None if field.computed else field_constraint(table, field)
    if compiled is not None:
        table.append_constraint(compiled)
        connection.execute(AddConstraint(compiled))
    preparer = connection.dialect.identifier_preparer
    table_name = preparer.format_table(table)
    column_name = preparer.quote(field.key)
    operation = (
        "SET NOT NULL"
        if field.required and not field.archived and not physical
        else "DROP NOT NULL"
    )
    connection.exec_driver_sql(
        "ALTER TABLE " + table_name + " ALTER COLUMN " + column_name + " " + operation
    )


def migrate_field_presence(
    connection: Connection, definition: ObjectDefinition
) -> frozenset[RecordReference]:
    """Idempotent migration under the schema publication transaction/lock.

    Business requiredness is actor/operation scoped. Structural system columns
    retain their native constraints. Version bumps fence clients holding old data.
    """
    if definition.persistence != "physical":
        return frozenset()
    table = record_table(definition)
    preparer = connection.dialect.identifier_preparer
    name = preparer.format_table(table)
    changed: set[RecordReference] = set()
    not_nullable = {
        item["name"]
        for item in inspect(connection).get_columns(table.name)
        if not item["nullable"]
    }
    for field in definition.fields:
        if field.type in RELATION_TYPES:
            continue
        column = table.c[field.key]
        if field.key in not_nullable:
            connection.exec_driver_sql(
                "ALTER TABLE "
                + name
                + " ALTER COLUMN "
                + preparer.quote(field.key)
                + " DROP NOT NULL"
            )
        if field.computed:
            continue
        if field.type in ARRAY_TYPES:
            condition, value = column.is_(None), []
        elif field.type in {"short_text", "long_text"}:
            condition, value = column == "", None
        else:
            continue
        changed.update(
            RecordReference(definition.key, record_id)
            for record_id in connection.execute(
                update(table)
                .where(condition)
                .values({field.key: value})
                .returning(table.c.record_id)
            ).scalars()
        )
    return frozenset(changed)
