"""Install relation tables through the existing schema transaction."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import (
    CheckConstraint,
    Index,
    Table,
    UniqueConstraint,
    func,
    inspect,
    select,
    text,
)
from sqlalchemy.schema import AddConstraint, DropConstraint

from mp_crm.orm.relations.tables import relation_table, relation_table_name
from mp_crm.records.errors import fail_definition
from mp_crm.records.storage import identity_table, physical_table_name

if TYPE_CHECKING:
    from collections.abc import Sequence

    from sqlalchemy import Connection, Inspector
    from sqlalchemy.engine.interfaces import ReflectedForeignKeyConstraint

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.relations.graph import RelationGraph
    from mp_crm.relations.models import RelationDefinition


def ensure_identity_pair(connection: Connection) -> None:
    expected = ("object_id", "id")
    found = inspect(connection).get_unique_constraints(identity_table.name)
    if any(tuple(item["column_names"]) == expected for item in found):
        return
    name = "uq_record_identity_object_id_id"
    if any(item["name"] == name for item in found):
        fail_definition(
            "Identity composite constraint conflicts with the required columns"
        )
    constraint = next(
        item
        for item in identity_table.constraints
        if isinstance(item, UniqueConstraint) and item.name == name
    )
    connection.execute(AddConstraint(constraint))


def _ensure_task_list_index(connection: Connection, table: Table, index: Index) -> None:
    existing = next(
        (
            item
            for item in inspect(connection).get_indexes(table.name)
            if item["name"] == index.name
        ),
        None,
    )
    if existing is not None:
        if (
            not existing["unique"]
            or existing["column_names"] != ["source_id"]
            or any(existing.get("dialect_options", {}).values())
        ):
            fail_definition("Task list membership index has incompatible options")
        return
    quoted = connection.dialect.identifier_preparer.quote_identifier(table.name)
    connection.execute(text(f"LOCK TABLE {quoted} IN SHARE MODE"))
    duplicates = connection.execute(
        select(table.c.source_id, func.array_agg(table.c.target_id))
        .group_by(table.c.source_id)
        .having(func.count() > 1)
        .order_by(table.c.source_id)
    ).all()
    if duplicates:
        details = "; ".join(
            f"{task}: {', '.join(sorted(map(str, lists)))}"
            for task, lists in duplicates
        )
        fail_definition(
            f"Multiple lists per task. Resolve these task/list IDs: {details}"
        )
    index.create(connection)


def ensure_relation_storage(connection: Connection, graph: RelationGraph) -> None:
    """Upgrade applied reverse indexes and factory Task edge attributes."""
    inspector = inspect(connection)
    for definition in graph.declared():
        table = relation_table(definition)
        if "manual_rank" in table.c:
            _ensure_task_list_index(
                connection,
                table,
                next(index for index in table.indexes if index.unique),
            )
        if "manual_rank" in table.c and not any(
            item["name"] == "manual_rank" for item in inspector.get_columns(table.name)
        ):
            connection.execute(
                text(f'ALTER TABLE "{table.name}" ADD COLUMN manual_rank bigint')
            )
        if "transition_rules" in table.c and not any(
            item["name"] == "transition_rules"
            for item in inspector.get_columns(table.name)
        ):
            connection.execute(
                text(f'ALTER TABLE "{table.name}" ADD COLUMN transition_rules jsonb')
            )
        name = f"ix_{definition.id.hex}_reverse"
        expected = next(index for index in table.indexes if index.name == name)
        columns = [column.name for column in expected.columns]
        found = next(
            (
                item
                for item in inspector.get_indexes(table.name)
                if item["name"] == name
            ),
            None,
        )
        if found is not None:
            if (
                found["unique"]
                or found.get("include_columns")
                or found.get("column_sorting")
                or any(found.get("dialect_options", {}).values())
            ):
                fail_definition(
                    "Applied relation reverse index has incompatible options"
                )
            if found["column_names"] == columns:
                continue
            if found["column_names"] != columns[:-1]:
                fail_definition(
                    "Applied relation reverse index has incompatible columns"
                )
            Index(name, *(table.c[key] for key in columns[:-1])).drop(connection)
        expected.create(connection)


@dataclass(frozen=True, slots=True)
class _RelationShape:
    columns: set[str]
    primary_key: list[str]
    foreign_keys: list[ReflectedForeignKeyConstraint]
    unique_keys: set[tuple[str, ...]]
    checks: set[str | None]


def _reflect_relation_shapes(
    inspector: Inspector, installed: Sequence[str], polymorphic: Sequence[str]
) -> dict[str, _RelationShape]:
    if not installed:
        return {}
    # Reflection stays inside this preflight's connection and never survives DDL.
    columns = inspector.get_multi_columns(filter_names=installed)
    primary_keys = inspector.get_multi_pk_constraint(filter_names=installed)
    foreign_keys = inspector.get_multi_foreign_keys(filter_names=installed)
    unique_keys = inspector.get_multi_unique_constraints(filter_names=installed)
    checks = (
        inspector.get_multi_check_constraints(filter_names=polymorphic)
        if polymorphic
        else {}
    )
    return {
        key[1]: _RelationShape(
            {item["name"] for item in table_columns},
            primary_keys[key]["constrained_columns"],
            foreign_keys[key],
            {tuple(item["column_names"]) for item in unique_keys[key]},
            {item["name"] for item in checks.get(key, ())},
        )
        for key, table_columns in columns.items()
    }


def _validate_existing(
    table: Table, definition: RelationDefinition, shape: _RelationShape
) -> None:
    actual = shape.columns
    expected = set(table.c.keys())
    if actual != expected and not (
        actual < expected and expected - actual <= {"manual_rank", "transition_rules"}
    ):
        fail_definition("Applied relation table has incompatible columns")
    if shape.primary_key != [column.name for column in table.primary_key]:
        fail_definition("Applied relation table has incompatible primary key")
    for constraint in table.foreign_key_constraints:
        if not any(
            item["constrained_columns"]
            == [element.parent.name for element in constraint.elements]
            and item["referred_columns"]
            == [element.column.name for element in constraint.elements]
            and item["referred_table"] == constraint.elements[0].column.table.name
            for item in shape.foreign_keys
        ):
            fail_definition("Applied relation table has incompatible typed references")
    expected_unique = {
        tuple(column.name for column in item.columns)
        for item in table.constraints
        if isinstance(item, UniqueConstraint)
    }
    if not expected_unique <= shape.unique_keys:
        fail_definition("Applied relation is missing cardinality constraints")
    if (
        definition.spec.polymorphic
        and f"ck_{definition.id.hex}_allowlist" not in shape.checks
    ):
        fail_definition("Applied relation is missing its target allowlist constraint")


def validate_relation_changes(
    connection: Connection, before: RelationGraph, after: RelationGraph
) -> None:
    """Check active and archived metadata-owned tables without altering data."""
    inspector = inspect(connection)
    names = set(inspector.get_table_names())
    old = {item.id for item in before.declared()}
    planned = [(relation_table_name(item), item) for item in after.declared()]
    if len({name for name, _ in planned}) != len(planned):
        fail_definition("Relation table naming collision")
    installed = [
        (name, definition)
        for name, definition in planned
        if definition.id in old and name in names
    ]
    shapes = _reflect_relation_shapes(
        inspector,
        [name for name, _ in installed],
        [name for name, definition in installed if definition.spec.polymorphic],
    )
    for name, definition in planned:
        if definition.id in old:
            shape = shapes.get(name)
            if shape is None:
                fail_definition(
                    "Applied relation table is missing; explicit repair is required"
                )
            table = relation_table(definition)
            _validate_existing(table, definition, shape)
            if definition.spec.polymorphic:
                incompatible = connection.execute(
                    select(table.c.source_id)
                    .where(
                        table.c.target_object_id.not_in(
                            [item.id for item in definition.targets]
                        )
                    )
                    .limit(1)
                ).first()
                if incompatible is not None:
                    fail_definition(
                        "Existing links use a target outside the new parent allowlist"
                    )
        elif name in names:
            fail_definition("Unknown existing table conflicts with a proposed relation")
    for definition in after.all():
        _validate_required_endpoint_data(connection, inspector, definition)


def _required_sides(definition: RelationDefinition) -> dict[str, ObjectDefinition]:
    result: dict[str, ObjectDefinition] = {}
    if definition.source.field(definition.spec.source_field).always_required:
        result["source"] = definition.source
    for target in definition.targets:
        field = definition.spec.inverse_field(target.key)
        if field is not None and target.field(field).always_required:
            # Keep existing static trigger names. Polymorphic targets need separate
            # guards; both stable UUID prefixes fit PostgreSQL's identifier limit.
            side = "t" + target.id.hex[:20] if definition.spec.polymorphic else "target"
            result[side] = target
    return result


def _missing_required_sql(
    connection: Connection,
    definition: RelationDefinition,
    side: str,
    owner_definition: ObjectDefinition,
) -> str:
    quote = connection.dialect.identifier_preparer.quote_identifier
    relation = quote(relation_table_name(definition))
    owner = quote(physical_table_name(owner_definition))
    column = "source_id" if side == "source" else "target_id"
    target_type = (
        f" AND edge.target_object_id='{owner_definition.id}'::uuid"
        if side != "source" and definition.spec.polymorphic
        else ""
    )
    return (
        f"SELECT 1 FROM {owner} owner WHERE NOT EXISTS "  # noqa: S608
        f"(SELECT 1 FROM {relation} edge WHERE edge.{column}=owner.record_id"
        f"{target_type}) LIMIT 1"
    )


def _validate_required_endpoint_data(
    connection: Connection, inspector: Inspector, definition: RelationDefinition
) -> None:
    required_sides = _required_sides(definition)
    if not required_sides:
        return
    relation_exists = inspector.has_table(relation_table_name(definition))
    quote = connection.dialect.identifier_preparer.quote_identifier
    for side, owner_definition in required_sides.items():
        owner_name = physical_table_name(owner_definition)
        if not inspector.has_table(owner_name):
            # A newly declared object has no persisted records to validate yet.
            continue
        if not relation_exists:
            owner = quote(owner_name)
            if connection.execute(
                text(
                    f"SELECT 1 FROM {owner} LIMIT 1"  # noqa: S608 -- metadata-derived
                )
            ).first():
                fail_definition("Existing records violate a required relation endpoint")
            continue
        query = text(
            _missing_required_sql(connection, definition, side, owner_definition)
        )
        if connection.execute(query).first():
            fail_definition("Existing records violate a required relation endpoint")


def _drop_required_guard(
    connection: Connection,
    definition: RelationDefinition,
    side: str,
    owner_definition: ObjectDefinition,
) -> None:
    quote = connection.dialect.identifier_preparer.quote_identifier
    suffix = definition.id.hex[:20] + "_" + side
    trigger = quote("trg_rel_required_" + suffix)
    function = quote("mp_rel_required_" + suffix)
    relation = quote(relation_table_name(definition))
    owner = quote(physical_table_name(owner_definition))
    for table in (relation, owner):
        connection.exec_driver_sql(f"DROP TRIGGER IF EXISTS {trigger} ON {table}")
    connection.exec_driver_sql(f"DROP FUNCTION IF EXISTS {function}()")


def _install_required_guard(
    connection: Connection,
    definition: RelationDefinition,
    side: str,
    owner_definition: ObjectDefinition,
) -> None:
    _drop_required_guard(connection, definition, side, owner_definition)
    quote = connection.dialect.identifier_preparer.quote_identifier
    suffix = definition.id.hex[:20] + "_" + side
    trigger = quote("trg_rel_required_" + suffix)
    function = quote("mp_rel_required_" + suffix)
    relation = quote(relation_table_name(definition))
    owner = quote(physical_table_name(owner_definition))
    missing = _missing_required_sql(connection, definition, side, owner_definition)
    connection.exec_driver_sql(
        f"CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $$ "
        f"BEGIN IF EXISTS ({missing}) THEN RAISE EXCEPTION "
        "'Required relation endpoint is empty' USING ERRCODE='23514'; "
        "END IF; RETURN NULL; END; $$"
    )
    for table in (relation, owner):
        connection.exec_driver_sql(
            f"CREATE CONSTRAINT TRIGGER {trigger} AFTER INSERT OR UPDATE OR DELETE "
            f"ON {table} DEFERRABLE INITIALLY DEFERRED FOR EACH ROW "
            f"EXECUTE FUNCTION {function}()"
        )


def _sync_required_guards(
    connection: Connection, before: RelationGraph, after: RelationGraph
) -> None:
    previous = {item.id: item for item in before.declared()}
    for definition in after.declared():
        old = previous.get(definition.id)
        before_sides = {} if old is None or old.spec.archived else _required_sides(old)
        after_sides = {} if definition.spec.archived else _required_sides(definition)
        if (
            old is not None
            and old.spec == definition.spec
            and before_sides.keys() == after_sides.keys()
        ):
            continue
        for side in before_sides.keys() | after_sides.keys():
            if old is not None and side in before_sides:
                _drop_required_guard(connection, old, side, before_sides[side])
            if side in after_sides:
                _install_required_guard(connection, definition, side, after_sides[side])


def apply_relations(
    connection: Connection, before: RelationGraph, after: RelationGraph
) -> None:
    validate_relation_changes(connection, before, after)
    ensure_identity_pair(connection)
    old = {item.id for item in before.declared()}
    for definition in after.declared():
        if definition.id not in old:
            relation_table(definition).create(connection, checkfirst=False)
    ensure_relation_storage(connection, after)
    previous = {item.id: item for item in before.declared()}
    for definition in after.declared():
        old_definition = previous.get(definition.id)
        if (
            old_definition is not None
            and old_definition.spec.allowed_targets != definition.spec.allowed_targets
        ):
            old_constraint = next(
                item
                for item in relation_table(old_definition).constraints
                if isinstance(item, CheckConstraint)
            )
            new_constraint = next(
                item
                for item in relation_table(definition).constraints
                if isinstance(item, CheckConstraint)
            )
            connection.execute(DropConstraint(old_constraint))
            connection.execute(AddConstraint(new_constraint))
    _sync_required_guards(connection, before, after)


def drop_relation(connection: Connection, definition: RelationDefinition) -> None:
    for side, owner in _required_sides(definition).items():
        _drop_required_guard(connection, definition, side, owner)
    relation_table(definition).drop(connection, checkfirst=False)
