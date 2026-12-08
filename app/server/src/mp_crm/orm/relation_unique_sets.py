"""Transactional uniqueness across typed record columns and single-valued edges."""

# All dynamic SQL identifiers are either dialect-quoted or locally generated
# positional aliases. Trigger bodies contain no externally supplied SQL.
# ruff: noqa: S608
from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import Uuid, column, inspect, text

from mp_crm.orm.relations.tables import relation_table_name
from mp_crm.orm.unique_conflicts import validate_unique_rows
from mp_crm.records.errors import (
    IndexStorageConflictError,
    UniqueSetProtectedError,
)
from mp_crm.records.index_definitions import (
    has_relation_member,
    relation_unique_table_name,
)
from mp_crm.records.naming import physical_table_name
from mp_crm.records.storage import column_type
from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from sqlalchemy import Connection

    from mp_crm.records.models import ObjectDefinition


@dataclass(frozen=True)
class Member:
    table: str
    owner: str
    value: str
    scalar_type: str | None


@dataclass(frozen=True)
class UniqueSet:
    table: str
    owner_table: str
    fields: tuple[str, ...]
    members: tuple[Member, ...]


def definitions(objects: Sequence[ObjectDefinition]) -> dict[str, UniqueSet]:
    result: dict[str, UniqueSet] = {}
    graph = None
    for obj in objects:
        for index in obj.indexes:
            if not has_relation_member(obj, index):
                continue
            if graph is None:
                graph = RelationGraph(objects, include_archived_objects=True)
            table = physical_table_name(obj)
            members: list[Member] = []
            for key in index.fields:
                field = obj.field(key)
                if field.type != "relation":
                    members.append(Member(table, "record_id", key, field.value_type))
                    continue
                edge = graph.endpoint(obj.key, key)
                forward = edge.source.key == obj.key and edge.spec.source_field == key
                owner, value = (
                    ("source_id", "target_id")
                    if forward
                    else ("target_id", "source_id")
                )
                members.append(Member(relation_table_name(edge), owner, value, None))
            name = relation_unique_table_name(obj.id, index.key)
            result[name] = UniqueSet(name, table, index.fields, tuple(members))
    return result


def changes(
    before: dict[str, UniqueSet], after: dict[str, UniqueSet]
) -> tuple[UniqueSet, ...]:
    return tuple(value for key, value in after.items() if before.get(key) != value)


def _qualifier(connection: Connection) -> Callable[[str], str]:
    quote = connection.dialect.identifier_preparer.quote_identifier
    schema = quote(str(connection.scalar(text("SELECT current_schema()"))))
    return lambda name: f"{schema}.{quote(name)}"


def _source(
    connection: Connection, spec: UniqueSet, new_constants: frozenset[str] = frozenset()
) -> str:
    qualified = _qualifier(connection)
    quote = connection.dialect.identifier_preparer.quote_identifier
    joins: list[str] = []
    values = ["r.record_id"]
    for i, member in enumerate(spec.members):
        if member.scalar_type is None:
            joins.append(
                f"LEFT JOIN {qualified(member.table)} e{i} "
                f"ON e{i}.{member.owner}=r.record_id"
            )
            values.append(f"e{i}.{member.value} AS v{i}")
        elif member.value in new_constants:
            # A non-null default is the same for every existing row.
            values.append(f"1 AS v{i}")
        else:
            values.append(f"r.{quote(member.value)} AS v{i}")
    return (
        f"SELECT {', '.join(values)} FROM {qualified(spec.owner_table)} r "
        + " ".join(joins)
    )


def validate_installed(connection: Connection, spec: UniqueSet) -> None:
    """Fail closed if published uniqueness no longer has all its physical guards."""
    qualified = _qualifier(connection)
    keys = [f"v{i}" for i in range(len(spec.members))]
    constraint = connection.scalar(
        text(
            "SELECT EXISTS(SELECT 1 FROM pg_constraint c "
            "WHERE c.conrelid=to_regclass(:name) AND c.contype='u' "
            "AND c.condeferrable AND c.condeferred AND c.convalidated AND "
            "ARRAY(SELECT a.attname::text FROM unnest(c.conkey) WITH ORDINALITY "
            "AS k(num,pos) JOIN pg_attribute a ON a.attrelid=c.conrelid AND "
            "a.attnum=k.num ORDER BY k.pos) = CAST(:keys AS text[]))"
        ),
        {"name": qualified(spec.table), "keys": keys},
    )
    if not constraint:
        message = (
            f"The published constraint for {', '.join(spec.fields)} is missing or "
            "differs from its definition."
        )
        raise IndexStorageConflictError(message)
    for i, member in enumerate(spec.members):
        name = f"{spec.table}_{i}"
        if not connection.scalar(
            text(
                "SELECT EXISTS(SELECT 1 FROM pg_trigger t "
                "WHERE t.tgrelid=to_regclass(:table) AND t.tgname=:name "
                "AND t.tgfoid=to_regprocedure(:function) AND t.tgenabled IN ('O','A'))"
            ),
            {
                "table": qualified(member.table),
                "name": name,
                "function": qualified(name) + "()",
            },
        ):
            message = (
                f"The trigger maintaining unique field {spec.fields[i]} is missing, "
                "disabled or bound to the wrong function."
            )
            raise IndexStorageConflictError(message)


def validate_existing(
    connection: Connection, spec: UniqueSet, new_constants: frozenset[str]
) -> None:
    names = inspect(connection)
    if not names.has_table(spec.owner_table):
        return
    for table in sorted({member.table for member in spec.members}):
        if names.has_table(table) and not connection.scalar(
            text("SELECT has_table_privilege(:table, 'TRIGGER')"),
            {"table": _qualifier(connection)(table)},
        ):
            raise UniqueSetProtectedError(
                tuple(
                    field
                    for field, member in zip(spec.fields, spec.members, strict=True)
                    if member.table == table
                )
            )
    scalar_columns = {c["name"] for c in names.get_columns(spec.owner_table)}
    if any(
        (member.scalar_type is None and not names.has_table(member.table))
        or (
            member.scalar_type is not None
            and member.value not in scalar_columns | new_constants
        )
        for member in spec.members
    ):
        # New members are populated by publication. The constraint also checks
        # the materialized values before the publication transaction commits.
        return
    rows = text(_source(connection, spec, new_constants)).columns(
        column("record_id", Uuid()),
        *(
            column(
                f"v{i}",
                column_type(member.scalar_type) if member.scalar_type else Uuid(),
            )
            for i, member in enumerate(spec.members)
        ),
    )
    validate_unique_rows(connection, rows.subquery(), spec.fields)


def _protect_projection(connection: Connection, table: str) -> None:
    # Deployment grants DML on future publisher tables by default. This derived
    # table is maintained only by its attached triggers, including after deploy.
    grants = connection.execute(
        text(
            "SELECT DISTINCT pg_get_userbyid(a.grantee) FROM pg_class c, "
            "LATERAL aclexplode(c.relacl) a WHERE c.oid=to_regclass(:name) "
            "AND a.grantee NOT IN (0,c.relowner)"
        ),
        {"name": table},
    ).scalars()
    quote = connection.dialect.identifier_preparer.quote_identifier
    roles = ["PUBLIC", *(quote(str(role)) for role in grants)]
    connection.exec_driver_sql(f"REVOKE ALL ON TABLE {table} FROM {', '.join(roles)}")


def install(connection: Connection, spec: UniqueSet) -> None:
    qualified = _qualifier(connection)
    quote = connection.dialect.identifier_preparer.quote_identifier
    table = qualified(spec.table)
    keys = [f"v{i}" for i in range(len(spec.members))]
    columns: list[str] = []
    for key, member in zip(keys, spec.members, strict=True):
        sql_type = (
            column_type(member.scalar_type).compile(dialect=connection.dialect)
            if member.scalar_type
            else "uuid"
        )
        columns.append(f"{key} {sql_type}")
    connection.exec_driver_sql(
        f"CREATE TABLE {table} (record_id uuid PRIMARY KEY REFERENCES "
        f"{qualified(spec.owner_table)}(record_id) ON DELETE CASCADE,"
        f"{', '.join(columns)}, UNIQUE ({', '.join(keys)}) "
        "DEFERRABLE INITIALLY DEFERRED)"
    )
    _protect_projection(connection, table)
    for i, member in enumerate(spec.members):
        key = keys[i]
        trigger = spec.table + "_" + str(i)
        function = qualified(trigger)
        owner = quote(member.owner)
        val = quote(member.value)
        if member.scalar_type:
            event = f"INSERT OR UPDATE OF {val}"
            clear = ""
        else:
            event = "INSERT OR UPDATE OR DELETE"
            clear = (
                f"IF TG_OP <> 'INSERT' THEN UPDATE {table} SET {key}=NULL "
                f"WHERE record_id=OLD.{owner}; END IF; "
                "IF TG_OP = 'DELETE' THEN RETURN NULL; END IF; "
            )
        # Update just this member. Concurrent writes to different endpoints
        # serialize on the same row without overwriting one another.
        connection.exec_driver_sql(
            f"CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql "
            "SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $fn$ BEGIN "
            f"{clear}INSERT INTO {table}(record_id,{key}) "
            f"VALUES (NEW.{owner}, NEW.{val}) "
            f"ON CONFLICT(record_id) DO UPDATE SET {key}=EXCLUDED.{key}; "
            "RETURN NULL; END $fn$"
        )
        connection.exec_driver_sql(f"REVOKE ALL ON FUNCTION {function}() FROM PUBLIC")
        connection.exec_driver_sql(
            f"CREATE TRIGGER {quote(trigger)} AFTER {event} "
            f"ON {qualified(member.table)} "
            f"FOR EACH ROW EXECUTE FUNCTION {function}()"
        )
    connection.exec_driver_sql(f"INSERT INTO {table} {_source(connection, spec)}")


def remove(connection: Connection, spec: UniqueSet) -> None:
    qualified = _qualifier(connection)
    quote = connection.dialect.identifier_preparer.quote_identifier
    for i, member in enumerate(spec.members):
        trigger = spec.table + "_" + str(i)
        connection.exec_driver_sql(
            f"DROP TRIGGER {quote(trigger)} ON {qualified(member.table)}"
        )
        connection.exec_driver_sql(f"DROP FUNCTION {qualified(trigger)}()")
    connection.exec_driver_sql(f"DROP TABLE {qualified(spec.table)}")
