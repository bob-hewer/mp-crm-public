"""Read-only PostgreSQL validation for a prepared schema plan; never alter data."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import inspect, literal, select, text
from sqlalchemy.schema import CreateTable

from mp_crm.fields.catalogue import RELATION_TYPES
from mp_crm.orm import relation_unique_sets
from mp_crm.orm.access.schema import validate_ownership_changes
from mp_crm.orm.contact_field_upgrade import grandfathered_value
from mp_crm.orm.unique_conflicts import validate_unique_rows
from mp_crm.records.codec import decode, encode
from mp_crm.records.errors import (
    IndexStorageConflictError,
    ValueValidationError,
    fail_definition,
)
from mp_crm.records.index_definitions import (
    native_indexes,
    physical_index_name,
    storage_indexes,
)
from mp_crm.records.storage import column_type, physical_table_name, record_table

POSTGRES_IDENTIFIER_LIMIT = 63


if TYPE_CHECKING:
    from sqlalchemy import Connection
    from sqlalchemy.sql.elements import ColumnElement

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.schema_change import SchemaChange
    from mp_crm.records.schema_plan import SchemaPlan

SCAN_BATCH_SIZE = 256


def migration_objects(connection: Connection, plan: SchemaPlan) -> list[str]:
    """Compare native shapes on stable applied field identities, before any DDL."""
    changed = {item.key for item in (*plan.new, *plan.removed)}
    for change in plan.changes:
        if change.before.snapshot == change.definition.snapshot and not change.updates:
            continue

        def native_shape(definition: ObjectDefinition) -> str:
            return str(
                CreateTable(record_table(definition)).compile(
                    dialect=connection.dialect
                )
            )

        relation_changes = (
            change.before.relations != change.definition.relations
            or any(
                field.before.type in RELATION_TYPES
                and field.before.required != field.after.required
                for field in change.updates
            )
        )
        if (
            change.additions
            or change.deletions
            or change.added_indexes
            or change.removed_indexes
            or relation_changes
            or any(
                field.contact_conversion
                or field.boolean_null_default is not None
                or field.pipeline_initial_default
                or field.restore_factory_default
                for field in change.updates
            )
            or native_shape(change.before) != native_shape(change.definition)
        ):
            changed.add(change.definition.key)
    return sorted(changed)


def validate_plan(connection: Connection, plan: SchemaPlan) -> None:
    """Validate all proposed native shapes and existing rows before business DDL."""
    validate_ownership_changes(connection, plan.existing, plan.candidates)
    previous = relation_unique_sets.definitions(plan.existing)
    proposed = relation_unique_sets.definitions(plan.candidates)
    for installed in previous.values():
        relation_unique_sets.validate_installed(connection, installed)
    defaults = {
        physical_table_name(change.definition): frozenset(
            field.key
            for field in change.additions
            if field.has_default and field.default is not None
        )
        for change in plan.changes
    }
    for added in relation_unique_sets.changes(previous, proposed):
        relation_unique_sets.validate_existing(
            connection, added, defaults.get(added.owner_table, frozenset())
        )
    names = set(inspect(connection).get_table_names())
    for definition in plan.candidates:
        if (
            len(physical_table_name(definition).encode("utf-8"))
            > POSTGRES_IDENTIFIER_LIMIT
        ):
            fail_definition("Physical table name exceeds PostgreSQL identifier length")
        record_table(definition)  # also validates generated index identifiers
    for change in plan.changes:
        table = record_table(change.before)
        if table.name not in names:
            fail_definition("An applied entity table is missing")
        _validate_table_shape(connection, change)
        _validate_field_data(connection, change)
        _validate_indexes(connection, change)


def _validate_table_shape(connection: Connection, change: SchemaChange) -> None:
    table = record_table(change.before)
    inspector = inspect(connection)
    actual = {item["name"]: item for item in inspector.get_columns(table.name)}
    if not set(table.c.keys()) <= actual.keys():
        fail_definition("An applied entity table has missing columns")
    for column in table.c:
        stored_type = actual[column.name]["type"].compile(dialect=connection.dialect)
        expected_type = column.type.compile(dialect=connection.dialect)
        if stored_type != expected_type or (
            actual[column.name]["nullable"] != column.nullable
            and not (
                change.before.persistence == "physical" and column.name != "record_id"
            )
        ):
            fail_definition(
                "An applied column differs from its registered type or nullability"
            )
    primary = inspector.get_pk_constraint(table.name)
    if primary["constrained_columns"] != ["record_id"]:
        fail_definition("An applied entity has an incompatible record identity key")
    if not any(
        key["constrained_columns"] == ["record_id"]
        and key["referred_table"] == "record_identity"
        and key["referred_columns"] == ["id"]
        for key in inspector.get_foreign_keys(table.name)
    ):
        fail_definition(
            "An applied entity has an incompatible record identity reference"
        )
    moving = {item.before.key for item in change.expression_retypes}
    if any(item.archive.key in actual for item in change.expression_retypes):
        fail_definition("An unowned column conflicts with the expression archive")
    if any(
        field.key in actual and field.key not in moving
        for field in change.additions
        if field.type not in RELATION_TYPES
    ):
        fail_definition("An unowned column conflicts with the proposed field")


def _validate_field_data(connection: Connection, change: SchemaChange) -> None:
    fields = tuple(
        item
        for item in change.updates
        if not item.after.archived
        and not item.after.computed
        and not item.before.virtual
        and item.after.type not in RELATION_TYPES
        # The release-owned conversion preserves individual invalid values and
        # records the exact exception in the same native DDL transaction.
        and not item.contact_conversion
    )
    if not fields:
        return
    table = record_table(change.before)
    statement = select(table.c.record_id, *(table.c[item.after.key] for item in fields))
    # Stream every row, including archived records. No unbounded fetch-all/backfill
    # through application reads, which could silently omit hidden/archived values.
    with connection.execute(
        statement.execution_options(stream_results=True, yield_per=SCAN_BATCH_SIZE)
    ) as rows:
        for batch in rows.mappings().partitions(SCAN_BATCH_SIZE):
            for row in batch:
                for item in fields:
                    field = item.after
                    value = row[field.key]
                    if value is None and item.boolean_null_default is not None:
                        value = item.boolean_null_default
                    if value is None and item.restore_factory_default:
                        value = decode(field, field.default)
                    try:
                        if (
                            change.definition.persistence == "physical"
                            and value in (None, "")
                            and not (
                                field.type == "boolean"
                                and field.config.get("nullable") is False
                            )
                        ):
                            continue
                        decode(field, encode(value))
                    except ValueValidationError:
                        if field.type in {
                            "email",
                            "phone",
                            "multi_email",
                            "multi_phone",
                        } and grandfathered_value(
                            connection, field, row["record_id"], encode(value)
                        ):
                            continue
                        fail_definition(
                            f"Existing data is incompatible with field '{field.key}'; "
                            "no schema changes were applied"
                        )


def _validate_indexes(connection: Connection, change: SchemaChange) -> None:
    table = record_table(change.before)
    actual = {
        item["name"]: item for item in inspect(connection).get_indexes(table.name)
    }
    old_indexes = {
        physical_index_name(change.before.key, item.key): item
        for item in native_indexes(change.before, storage_indexes(change.before))
    }
    # One catalog read validates every declared index, including opclass namespace.
    shapes = (
        {
            row.name: row
            for row in connection.execute(
                text(
                    "SELECT ic.relname AS name, am.amname AS method, "
                    "array_agg(ns.nspname || '.' || oc.opcname ORDER BY k.position) "
                    "AS opclasses, "
                    "bool_and(oc.opcdefault) AS all_default "
                    "FROM pg_index i JOIN pg_class ic ON ic.oid=i.indexrelid "
                    "JOIN pg_am am ON am.oid=ic.relam "
                    "CROSS JOIN LATERAL unnest(i.indclass::oid[]) "
                    "WITH ORDINALITY AS k(opclass_id, position) "
                    "JOIN pg_opclass oc ON oc.oid=k.opclass_id "
                    "JOIN pg_namespace ns ON ns.oid=oc.opcnamespace "
                    "WHERE i.indrelid=to_regclass(:table_name) "
                    "GROUP BY ic.relname, am.amname"
                ),
                {
                    "table_name": connection.dialect.identifier_preparer.format_table(
                        table
                    )
                },
            )
        }
        if old_indexes
        else {}
    )
    for name, expected in old_indexes.items():
        installed = actual.get(name)
        shape = shapes.get(name)
        if (
            installed is None
            or tuple(installed["column_names"]) != expected.fields
            or bool(installed["unique"]) != expected.unique
            or shape is None
            or shape.method != ("gin" if expected.method == "gin_trgm" else "btree")
            or (
                tuple(shape.opclasses)
                != ("public.gin_trgm_ops",) * len(expected.fields)
                if expected.method == "gin_trgm"
                else not shape.all_default
            )
        ):
            message = (
                f"The installed index for {', '.join(expected.fields)} differs "
                "from its published definition."
            )
            raise IndexStorageConflictError(message)
    additions = {field.key: field for field in change.additions}
    for index in native_indexes(change.definition, change.added_indexes):
        name = physical_index_name(change.definition.key, index.key)
        if name in actual and name not in old_indexes:
            message = (
                f"The database index name for {', '.join(index.fields)} "
                "is occupied by an index outside the published configuration."
            )
            raise IndexStorageConflictError(message)
        if not index.unique:
            continue
        # Disabling a virtual field stages its actual evaluated value only inside
        # apply. PostgreSQL then validates the new index atomically; preview must
        # not pretend its stale reserved column is the computed value.
        frozen_fields = {
            item.after.key
            for item in change.updates
            if item.before.virtual and not item.after.computed
        }
        if frozen_fields.intersection(index.fields):
            continue
        columns: list[ColumnElement[object]] = []
        for key in index.fields:
            field = additions.get(key)
            if field is None:
                columns.append(table.c[key])
            else:
                value = decode(field, field.default) if field.has_default else None
                columns.append(literal(value, type_=column_type(field.value_type)))
        rows = select(
            table.c.record_id,
            *(value.label(f"v{i}") for i, value in enumerate(columns)),
        ).select_from(table)
        validate_unique_rows(connection, rows.subquery(), index.fields)
