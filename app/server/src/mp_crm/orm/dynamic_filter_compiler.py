"""Compile authorized dynamic operands; no expression strings or caller SQL."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING
from typing import cast as type_cast

from sqlalchemy import (
    Date,
    DateTime,
    Integer,
    String,
    and_,
    any_,
    cast,
    func,
    literal,
    or_,
    select,
)
from sqlalchemy.sql.selectable import ScalarSelect

from mp_crm.orm.filter_expression import compile_expression
from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.record_fields import record_field_column
from mp_crm.orm.record_selection import visibility_predicate
from mp_crm.orm.relation_filter_compiler import relation_filter_predicate
from mp_crm.orm.scalar_predicate import scalar_predicate
from mp_crm.records.dynamic_values import DynamicOperand
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import AUTHOR_KEYS, readable_field
from mp_crm.records.filter_expression import parsed
from mp_crm.records.filters import RelationFilter
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from sqlalchemy.sql.elements import ColumnElement
    from sqlalchemy.sql.schema import Table

    from mp_crm.records.filters import DynamicFilter
    from mp_crm.records.selection import DynamicValueScope, RecordSelection


def dynamic_value(
    item: DynamicFilter,
    table: Table,
    selection: RecordSelection | None,
    *,
    tables: QueryTables | None = None,
    left: ColumnElement[object] | None = None,
) -> ColumnElement[object]:
    tables = tables or QueryTables()
    operand = item.operand
    if operand.expression is not None:
        return compile_expression(
            parsed(operand.expression, strict_arithmetic=operand.strict_arithmetic),
            lambda path: _field_value(
                replace(item, operand=DynamicOperand(path=path)),
                table,
                selection,
                tables=tables,
                expression_input=True,
            ),
            strict_arithmetic=operand.strict_arithmetic,
        )
    if operand.context == "current_datetime":
        return func.date_trunc("second", func.statement_timestamp())
    if operand.context == "current_date":
        return type_cast(
            "ColumnElement[object]",
            cast(func.timezone(operand.time_zone, func.statement_timestamp()), Date),
        )
    if operand.context == "current_record":
        return identity_table.c.id
    if operand.context == "current_user":
        if selection is None or selection.actor_id is None:
            fail_value("Current user requires an authorized execution context")
        return literal(
            str(selection.actor_id)
            if item.field in AUTHOR_KEYS
            and not any(
                scope.field == item.field for scope in selection.relation_filters
            )
            else selection.actor_id
        )
    return _field_value(item, table, selection, tables=tables, left=left)


def _field_value(  # noqa: PLR0913 - explicit origin for typed predicate columns
    item: DynamicFilter,
    table: Table,
    selection: RecordSelection | None,
    *,
    tables: QueryTables | None = None,
    expression_input: bool = False,
    left: ColumnElement[object] | None = None,
) -> ColumnElement[object]:
    tables = tables or QueryTables()
    operand = item.operand
    if selection is None:
        fail_value("Dynamic field requires an authorized query context")
    candidates = tuple(
        value
        for value in selection.dynamic_values
        if value.path == operand.path
        and (not operand.object_key or value.definition.key == operand.object_key)
    )
    # Repeated conditions may authorize the same source more than once. Distinct
    # scopes (for example different polymorphic targets) remain ambiguous.
    if not candidates or any(
        candidate != candidates[0] for candidate in candidates[1:]
    ):
        fail_value("Dynamic field is not authorized")
    scope = candidates[0]
    if scope.reference_scope is not None:
        return _reference_value(scope, tables=tables)
    relation = scope.relation_scope
    if relation is None:
        right = record_field_column(table, scope.field)
    else:
        edge = tables.relation(relation.relation).alias()
        target = identity_table.alias()
        storage = tables.record(scope.definition).alias()
        anchor = edge.c.target_id if relation.reverse else edge.c.source_id
        target_id = edge.c.source_id if relation.reverse else edge.c.target_id
        rule = next(
            rule
            for object_id, rule in relation.targets
            if object_id == scope.definition.id
        )
        clauses = [
            anchor == identity_table.c.id,
            target.c.object_id == scope.definition.id,
            target.c.deleted_at.is_(None),
            visibility_predicate(rule, target, tables=tables),
        ]
        if "target_object_id" in edge.c:
            clauses.append(
                edge.c.target_object_id
                == (
                    identity_table.c.object_id
                    if relation.reverse
                    else target.c.object_id
                )
            )
        projected = record_field_column(storage, scope.field, identity=target)
        if not expression_input and readable_field(
            scope.definition, scope.field
        ).value_type in {
            "string_array",
            "multi_url",
            "multi_enum",
            "multi_email",
            "multi_phone",
        }:
            projected = func.unnest(projected)
        if (
            not expression_input
            and isinstance(
                (
                    left if left is not None else record_field_column(table, item.field)
                ).type,
                String,
            )
            and not isinstance(projected.type, String)
        ):
            projected = cast(projected, String)
        right = (
            select(projected)
            .select_from(
                edge.join(target, target.c.id == target_id).join(
                    storage, storage.c.record_id == target.c.id
                )
            )
            .where(*clauses)
            .correlate(identity_table)
            .scalar_subquery()
        )
    if (
        not expression_input
        and item.operator not in {"in", "not_in"}
        and isinstance(
            (left if left is not None else record_field_column(table, item.field)).type,
            String,
        )
        and not isinstance(right.type, String)
    ):
        return type_cast("ColumnElement[object]", cast(right, String))
    return type_cast("ColumnElement[object]", right)


def _reference_value(
    scope: DynamicValueScope, *, tables: QueryTables
) -> ColumnElement[object]:
    source = identity_table
    clauses: list[ColumnElement[bool]] = []
    from_clause = source
    if scope.relation_scope is not None:
        relation = scope.relation_scope
        edge = tables.relation(relation.relation).alias()
        target = identity_table.alias()
        anchor = edge.c.target_id if relation.reverse else edge.c.source_id
        target_id = edge.c.source_id if relation.reverse else edge.c.target_id
        from_clause = edge.join(target, target.c.id == target_id)
        clauses.extend(
            [
                anchor == identity_table.c.id,
                target.c.object_id == scope.definition.id,
                target.c.deleted_at.is_(None),
            ]
        )
        clauses.append(
            visibility_predicate(
                next(
                    rule
                    for object_id, rule in relation.targets
                    if object_id == scope.definition.id
                ),
                target,
                tables=tables,
            )
        )
        if "target_object_id" in edge.c:
            clauses.append(
                edge.c.target_object_id
                == (
                    identity_table.c.object_id
                    if relation.reverse
                    else target.c.object_id
                )
            )
        source = target
    reference = scope.reference_scope
    if reference is None:
        fail_value("Reference scope required")
    edge = tables.relation(reference.relation).alias()
    target = identity_table.alias()
    anchor = edge.c.target_id if reference.reverse else edge.c.source_id
    target_id = edge.c.source_id if reference.reverse else edge.c.target_id
    if scope.relation_scope is None:
        from_clause = edge.join(target, target.c.id == target_id)
        clauses.append(anchor == identity_table.c.id)
    else:
        from_clause = from_clause.join(edge, anchor == source.c.id).join(
            target, target.c.id == target_id
        )
    clauses.extend(
        [
            target.c.deleted_at.is_(None),
            or_(
                *(
                    and_(
                        target.c.object_id == object_id,
                        visibility_predicate(rule, target, tables=tables),
                    )
                    for object_id, rule in reference.targets
                )
            ),
        ]
    )
    if "target_object_id" in edge.c:
        clauses.append(
            edge.c.target_object_id
            == (source.c.object_id if reference.reverse else target.c.object_id)
        )
    return type_cast(
        "ColumnElement[object]",
        select(target.c.id)
        .select_from(from_clause)
        .where(*clauses)
        .correlate(identity_table)
        .scalar_subquery(),
    )


def dynamic_predicate(
    item: DynamicFilter,
    table: Table,
    selection: RecordSelection | None,
    *,
    tables: QueryTables | None = None,
    left: ColumnElement[object] | None = None,
) -> ColumnElement[bool]:
    tables = tables or QueryTables()
    if item.operand.context == "current_year":
        left = record_field_column(table, item.field) if left is None else left
        zone = item.operand.time_zone
        start = func.date_trunc("year", func.timezone(zone, func.statement_timestamp()))
        end = func.make_date(func.cast(func.extract("year", start), Integer) + 1, 1, 1)
        if isinstance(left.type, Date):
            begin, until = cast(start, Date), end
        else:
            begin, until = (
                func.timezone(zone, start),
                func.timezone(zone, cast(end, DateTime)),
            )
        inside = and_(left >= begin, left < until)
        return inside if item.operator == "eq" else ~inside
    right = dynamic_value(item, table, selection, tables=tables, left=left)
    if selection and any(
        scope.field == item.field for scope in selection.relation_filters
    ):
        return relation_filter_predicate(
            RelationFilter(item.field, item.operator),
            selection,
            tables=tables,
            dynamic_id=right,
            target_key="User" if item.operand.context == "current_user" else None,
        )
    left = record_field_column(table, item.field) if left is None else left
    return scalar_predicate(
        item.operator,
        left,
        right,
        lambda: (
            left.in_(right.element)
            if isinstance(right, ScalarSelect)
            else left == any_(right)
        ),
    )
