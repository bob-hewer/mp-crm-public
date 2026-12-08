"""Owner-installed typed capabilities for custom fields on protected system tables."""

from __future__ import annotations

import json
from pathlib import Path
from typing import TYPE_CHECKING, cast
from uuid import UUID

from sqlalchemy import Connection, select, text, update

from mp_crm.fields.catalogue import SCALAR_TYPES
from mp_crm.records.codec import decode, encode
from mp_crm.records.index_definitions import native_indexes
from mp_crm.records.storage import (
    column_type,
    fields_table,
    identity_table,
    objects_table,
)

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.schema_change import SchemaChange


def install_system_capabilities(
    connection: Connection,
    runtime: str,
    publisher: str,
    definitions: Sequence[ObjectDefinition],
) -> None:
    quote = connection.dialect.identifier_preparer.quote_identifier
    schema = str(connection.scalar(text("SELECT current_schema()")))
    namespace = quote(schema)
    owner = str(connection.scalar(text("SELECT current_user")))
    protected: dict[str, object] = {}
    system_ids: list[str] = []
    for definition in definitions:
        object_id = connection.execute(
            select(objects_table.c.id).where(objects_table.c.key == definition.key)
        ).scalar_one()
        system_ids.append(str(object_id))
        builtin_ids = list(
            connection.execute(
                select(fields_table.c.id).where(
                    fields_table.c.object_id == object_id,
                    fields_table.c.key.in_([field.key for field in definition.fields]),
                )
            ).scalars()
        )
        protected[definition.key] = {
            "fields": ["record_id", *[field.key for field in definition.fields]],
            "constraints": ["ck_field_" + field_id.hex for field_id in builtin_ids],
            "indexes": [index.key for index in definition.indexes],
        }
    type_map = {
        kind: str(column_type(kind).compile(dialect=connection.dialect))
        for kind in sorted(SCALAR_TYPES)
    }
    # Constants originate only from shipped metadata and the installed field IDs,
    # never a publisher request. JSON literals use bound PostgreSQL quoting.
    constants = connection.execute(
        text(
            "SELECT quote_literal(:protected), quote_literal(:types), "
            "quote_literal(:ids)"
        ),
        {
            "protected": json.dumps(protected),
            "types": json.dumps(type_map),
            "ids": json.dumps(system_ids),
        },
    ).one()
    field_function = f"{namespace}.mp_publish_system_field"
    body = (
        _FIELD_CAPABILITY.replace("__PROTECTED__", str(constants[0]))
        .replace("__TYPES__", str(constants[1]))
        .replace("__SCHEMA__", namespace)
        .replace("__SCHEMA_LITERAL__", "'" + schema.replace("'", "''") + "'")
    )
    connection.execute(
        text(
            f"CREATE OR REPLACE FUNCTION {field_function}(entity text, command jsonb) "
            "RETURNS uuid[] LANGUAGE plpgsql SECURITY DEFINER "
            "SET search_path=pg_catalog,pg_temp "
            f"AS $capability$ {body} $capability$"
        )
    )
    delete_function = f"{namespace}.mp_publish_delete_identity"
    connection.execute(
        text(
            f"CREATE OR REPLACE FUNCTION {delete_function}(target uuid) "  # noqa: S608 - identifiers and shipped constants are PostgreSQL-quoted.
            "RETURNS void LANGUAGE plpgsql SECURITY DEFINER "
            "SET search_path=pg_catalog,pg_temp AS $capability$ "
            f"BEGIN IF {constants[2]}::jsonb ? target::text THEN "
            "RAISE EXCEPTION 'System identities are protected' USING ERRCODE='42501'; "
            f"END IF; DELETE FROM {namespace}.record_identity "
            "WHERE object_id=target; END "
            "$capability$"
        )
    )
    attachment_function = f"{namespace}.mp_resolve_retained_attachments"
    connection.exec_driver_sql(
        f"CREATE OR REPLACE FUNCTION {attachment_function}"  # noqa: S608 - owner-quoted namespace
        "(entity text, source_key text, target_key text, decision uuid) RETURNS void "
        "LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp "
        "AS $capability$ DECLARE owner_id uuid; BEGIN "
        f"SELECT o.id INTO STRICT owner_id FROM {namespace}.mp_registry_object o "
        f"JOIN {namespace}.mp_field_retirement r ON r.object_key=o.key "
        f"JOIN {namespace}.mp_registry_field s ON s.object_id=o.id "
        "AND s.key=r.field_key "
        "WHERE o.key=entity AND r.field_key=source_key AND r.pending "
        "AND r.decision_id=decision AND s.type='attachments'; "
        f"IF target_key IS NULL THEN DELETE FROM {namespace}.mp_attachment "
        "WHERE object_id=owner_id AND field_key=source_key; "
        "ELSIF target_key <> source_key AND EXISTS("
        f"SELECT 1 FROM {namespace}.mp_registry_field "
        "WHERE object_id=owner_id AND key=target_key AND type='attachments') THEN "
        f"UPDATE {namespace}.mp_attachment SET field_key=target_key "
        "WHERE object_id=owner_id AND field_key=source_key; "
        "ELSE RAISE EXCEPTION 'Invalid attachment destination' USING ERRCODE='42501'; "
        "END IF; END $capability$"
    )
    for signature in (
        field_function + "(text,jsonb)",
        delete_function + "(uuid)",
        attachment_function + "(text,text,text,uuid)",
    ):
        connection.exec_driver_sql(
            f"ALTER FUNCTION {signature} OWNER TO {quote(owner)}"
        )
        connection.exec_driver_sql(
            f"REVOKE ALL ON FUNCTION {signature} FROM PUBLIC, {quote(runtime)}"
        )
        connection.exec_driver_sql(
            f"GRANT EXECUTE ON FUNCTION {signature} TO {quote(publisher)}"
        )


_FIELD_CAPABILITY = Path(__file__).with_suffix(".sql").read_text(encoding="utf-8")


def has_system_capability(connection: Connection) -> bool:
    return (
        connection.scalar(
            text("SELECT to_regprocedure('mp_publish_system_field(text,jsonb)')")
        )
        is not None
    )


def needs_system_capability(
    connection: Connection, definition: ObjectDefinition
) -> bool:
    if definition.persistence != "system" or not has_system_capability(connection):
        return False
    name = connection.dialect.identifier_preparer.quote_identifier(
        "record_" + definition.key
    )
    return not connection.scalar(
        text(
            "SELECT pg_has_role(c.relowner, 'USAGE') FROM pg_class c "
            "WHERE c.oid=to_regclass(:name)"
        ),
        {"name": name},
    )


def _command(
    connection: Connection, entity: str, command: dict[str, object]
) -> set[UUID]:
    value = connection.scalar(
        text("SELECT mp_publish_system_field(:entity, CAST(:command AS jsonb))"),
        {"entity": entity, "command": json.dumps(command)},
    )
    return (
        {UUID(str(item)) for item in cast("list[object]", value)}
        if isinstance(value, list)
        else set()
    )


def evolve_system_record_table(connection: Connection, change: SchemaChange) -> None:
    entity = change.definition.key
    for index in native_indexes(change.before, change.removed_indexes):
        _command(connection, entity, {"operation": "index_drop", "key": index.key})
    for field in change.deletions:
        _command(
            connection,
            entity,
            {
                "operation": "drop",
                "key": field.key,
                "type": field.value_type,
                "fieldId": str(field.id),
            },
        )
    for field in change.additions:
        _command(
            connection,
            entity,
            {
                "operation": "add",
                "key": field.key,
                "type": field.value_type,
                "fieldId": str(field.id),
            },
        )
    affected = (*change.additions, *(item.after for item in change.updates))
    defaults = {
        field.key: decode(field, field.default)
        for field in change.additions
        if field.has_default and field.default is not None
    }
    defaults.update(
        {
            item.after.key: item.boolean_null_default
            for item in change.updates
            if item.boolean_null_default is not None
        }
    )
    changed: set[UUID] = set()
    for field in affected:
        if field.key in defaults:
            changed.update(
                _command(
                    connection,
                    entity,
                    {
                        "operation": "backfill",
                        "key": field.key,
                        "type": field.value_type,
                        "fieldId": str(field.id),
                        "value": encode(defaults[field.key]),
                    },
                )
            )
    if changed:
        connection.execute(
            update(identity_table)
            .where(
                identity_table.c.object_id == change.definition.id,
                identity_table.c.id.in_(changed),
            )
            .values(version=identity_table.c.version + 1, updated_at=text("now()"))
        )
    for field in affected:
        _command(
            connection,
            entity,
            {
                "operation": "check",
                "key": field.key,
                "type": field.value_type,
                "fieldId": str(field.id),
                "config": field.config,
                "archived": field.archived,
                "required": field.required,
            },
        )
    for index in native_indexes(change.definition, change.added_indexes):
        _command(
            connection,
            entity,
            {
                "operation": "index_add",
                "key": index.key,
                "fields": index.fields,
                "unique": index.unique,
                "method": index.method,
            },
        )
