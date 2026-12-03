"""Atomic contact conversion and exact old-value issue receipts owned by upgrade."""

from __future__ import annotations

import hashlib
import json
from typing import TYPE_CHECKING, cast
from uuid import NAMESPACE_URL, UUID, uuid5

from sqlalchemy import (
    Boolean,
    Column,
    ForeignKey,
    Integer,
    String,
    Table,
    Text,
    Uuid,
    select,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.exc import IntegrityError

from mp_crm.calculations.field_value import value_field
from mp_crm.fields.contact_migration import migrated_value, migration_failure_reason
from mp_crm.records.codec import encode
from mp_crm.records.storage import (
    SYSTEM_METADATA,
    fields_table,
    identity_table,
    objects_table,
    record_table,
)

if TYPE_CHECKING:
    from collections.abc import Collection, Mapping

    from sqlalchemy import Connection
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

    from mp_crm.records.models import FieldDefinition, ObjectDefinition, ScalarValue
    from mp_crm.records.schema_change import FieldChange, SchemaChange

contact_upgrade_marker = Table(
    "mp_contact_field_upgrade",
    SYSTEM_METADATA,
    Column("revision", Integer, primary_key=True),
)
contact_issues = Table(
    "mp_contact_field_issue",
    SYSTEM_METADATA,
    Column("id", Uuid[UUID], primary_key=True),
    Column(
        "object_id",
        Uuid[UUID],
        ForeignKey(objects_table.c.id, ondelete="CASCADE"),
        nullable=False,
    ),
    Column(
        "field_id",
        Uuid[UUID],
        ForeignKey(fields_table.c.id, ondelete="CASCADE"),
        nullable=False,
    ),
    Column(
        "record_id", Uuid[UUID], ForeignKey(identity_table.c.id, ondelete="CASCADE")
    ),
    Column("value_hash", String(64)),
    Column("original_value", JSONB),
    Column("reason", Text, nullable=False),
    Column("resolved", Boolean, nullable=False, server_default="false"),
    Column("reported", Boolean, nullable=False, server_default="false"),
    Column("task_id", Uuid[UUID]),
)
CONTACT_UPGRADE_REVISION = 1


def value_hash(value: object) -> str:
    encoded = json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":")
    )
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def record_contact_issue(  # noqa: PLR0913 - complete, exact migration issue identity
    connection: Connection,
    definition: ObjectDefinition,
    field: FieldDefinition,
    record_id: UUID | None,
    value: object,
    reason: str,
) -> None:
    identifier = uuid5(
        NAMESPACE_URL, f"mp-crm:contact-upgrade:1:{field.id}:{record_id or 'metadata'}"
    )
    statement = insert(contact_issues).values(
        id=identifier,
        object_id=definition.id,
        field_id=field.id,
        record_id=record_id,
        value_hash=value_hash(value) if record_id is not None else None,
        original_value=value,
        reason=reason,
    )
    connection.execute(
        statement.on_conflict_do_nothing(index_elements=[contact_issues.c.id])
    )


def grandfathered_value(
    connection: Connection, field: FieldDefinition, record_id: UUID, value: object
) -> bool:
    return bool(
        connection.scalar(
            select(contact_issues.c.id).where(
                contact_issues.c.field_id == field.id,
                contact_issues.c.record_id == record_id,
                contact_issues.c.value_hash == value_hash(value),
                contact_issues.c.resolved.is_(False),
            )
        )
    )


async def resolve_contact_issues(
    session: AsyncSession,
    definition: ObjectDefinition,
    record_id: UUID,
    keys: Collection[str],
) -> None:
    ids = [
        field.id
        for field in definition.fields
        if field.key in keys
        and field.type in {"email", "phone", "multi_email", "multi_phone"}
    ]
    if ids:
        await session.execute(
            update(contact_issues)
            .where(
                contact_issues.c.record_id == record_id,
                contact_issues.c.field_id.in_(ids),
                contact_issues.c.resolved.is_(False),
            )
            .values(resolved=True)
        )


async def unchanged_contact_issues(
    session: AsyncSession,
    definition: ObjectDefinition,
    record_id: UUID,
    values: Mapping[str, ScalarValue],
    supplied: Collection[str],
) -> frozenset[str]:
    fields = {
        field.id: field.key
        for field in definition.fields
        if field.type in {"email", "phone", "multi_email", "multi_phone"}
        and field.key not in supplied
    }
    if not fields:
        return frozenset()
    rows = (
        await session.execute(
            select(contact_issues.c.field_id, contact_issues.c.value_hash).where(
                contact_issues.c.record_id == record_id,
                contact_issues.c.field_id.in_(fields),
                contact_issues.c.resolved.is_(False),
            )
        )
    ).all()
    return frozenset(
        fields[row.field_id]
        for row in rows
        if row.value_hash == value_hash(encode(values.get(fields[row.field_id])))
    )


def _convert_column(
    connection: Connection, before: Table, after: Table, item: FieldChange
) -> None:
    quote = connection.dialect.identifier_preparer
    table_name = quote.format_table(before)
    # Drop old length/cardinality constraints before converting native column
    # storage. New checks are installed by the ordinary DDL owner after this.
    column = quote.quote(item.before.key)
    constraint = quote.quote("ck_field_" + item.before.id.hex)
    connection.exec_driver_sql(
        f"ALTER TABLE {table_name} DROP CONSTRAINT IF EXISTS {constraint}"
    )
    old_type = before.c[item.before.key].type.compile(dialect=connection.dialect)
    new_type = after.c[item.after.key].type.compile(dialect=connection.dialect)
    if old_type != new_type:
        expression = (
            f"CASE WHEN {column} IS NULL OR {column} = '' THEN ARRAY[]::text[] "
            f"ELSE ARRAY[{column}]::text[] END"
            if new_type == "TEXT[]" and old_type != "TEXT[]"
            else f"{column}::{new_type}"
        )
        connection.exec_driver_sql(
            f"ALTER TABLE {table_name} ALTER COLUMN {column} TYPE {new_type} "
            f"USING {expression}"
        )


def _normalize_row(
    connection: Connection,
    change: SchemaChange,
    row: Mapping[str, object],
    country: str | None,
) -> bool:
    after = record_table(change.definition)
    record_id = cast("UUID", row["record_id"])
    changed = False
    for item in change.updates:
        if not (item.contact_conversion or item.contact_projection):
            continue
        stored = cast("ScalarValue", row[item.after.key])
        # DDL wraps a former scalar collection to preserve its original text.
        original = (
            stored[0]
            if item.before.value_type != "string_array"
            and item.after.value_type.startswith("multi_")
            and isinstance(stored, (list, tuple))
            and stored
            else stored
        )
        value, valid = migrated_value(value_field(item.after), original, country)
        if not valid:
            record_contact_issue(
                connection,
                change.definition,
                item.after,
                record_id,
                encode(stored),
                migration_failure_reason(value_field(item.after), original, country),
            )
            continue
        if encode(value) == encode(stored):
            continue
        try:
            with connection.begin_nested():
                connection.execute(
                    update(after)
                    .where(after.c.record_id == record_id)
                    .values({item.after.key: value})
                )
        except IntegrityError as error:
            if getattr(error.orig, "sqlstate", None) != "23505":
                raise
            record_contact_issue(
                connection,
                change.definition,
                item.after,
                record_id,
                encode(stored),
                "duplicate_after_normalization",
            )
        else:
            changed = True
    return changed


def convert_contact_columns(
    connection: Connection, change: SchemaChange, country: str | None
) -> set[UUID]:
    conversions = tuple(
        item
        for item in change.updates
        if item.contact_conversion or item.contact_projection
    )
    if not conversions:
        return set()
    before, after = record_table(change.before), record_table(change.definition)
    for item in conversions:
        _convert_column(connection, before, after, item)
    changed: set[UUID] = set()
    statement = select(
        after.c.record_id, *(after.c[item.after.key] for item in conversions)
    ).order_by(after.c.record_id)
    with connection.execute(
        statement.execution_options(stream_results=True, yield_per=256)
    ) as rows:
        for row in rows.mappings():
            if _normalize_row(
                connection, change, cast("Mapping[str, object]", row), country
            ):
                changed.add(cast("UUID", row["record_id"]))
    # The publication calculation hook fences each changed record exactly once.
    return changed


async def migration_pending(connection: AsyncConnection) -> bool:
    return (
        await connection.scalar(
            select(contact_upgrade_marker.c.revision).where(
                contact_upgrade_marker.c.revision == CONTACT_UPGRADE_REVISION
            )
        )
        is None
    )


async def finish_contact_upgrade(connection: AsyncConnection) -> None:
    await connection.execute(
        insert(contact_upgrade_marker)
        .values(revision=CONTACT_UPGRADE_REVISION)
        .on_conflict_do_nothing()
    )
