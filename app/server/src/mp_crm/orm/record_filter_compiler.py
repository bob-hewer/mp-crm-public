"""Compile validated record filters into SQLAlchemy conditions."""

from collections.abc import Sequence

from sqlalchemy import and_, false, literal, or_, select
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.sql.schema import Table

from mp_crm.orm.dynamic_filter_compiler import dynamic_predicate
from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.record_fields import record_field_column
from mp_crm.orm.related_field_projection import related_columns
from mp_crm.orm.relation_filter_compiler import relation_filter_predicate
from mp_crm.orm.scalar_predicate import scalar_predicate
from mp_crm.records.errors import fail_value
from mp_crm.records.filters import (
    DynamicFilter,
    FilterGroup,
    FilterNode,
    InFilter,
    IsNullFilter,
    RecordFilter,
    RelationFilter,
)
from mp_crm.records.predicate_program import GROUPS
from mp_crm.records.selection import RecordSelection


def _contains_pattern(value: str) -> str:
    escaped = value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    return f"%{escaped}%"


def compile_record_filters(
    *,
    table: Table,
    filters: Sequence[FilterNode],
    selection: RecordSelection | None = None,
    tables: QueryTables | None = None,
) -> tuple[ColumnElement[bool], ...]:
    """Convert validated filter contracts to bound SQL predicates."""
    tables = tables or QueryTables()
    compiled: list[ColumnElement[bool]] = []
    for filter_ in filters:
        if isinstance(filter_, FilterGroup):
            nested = compile_record_filters(
                table=table, filters=filter_.filters, selection=selection, tables=tables
            )
            compiled.append((or_ if GROUPS[filter_.logic] else and_)(*nested))
            continue
        if "." in filter_.field:
            scope = (
                next(
                    (
                        scope
                        for scope in selection.dynamic_values
                        if scope.path == filter_.field
                    ),
                    None,
                )
                if selection
                else None
            )
            if scope is None:
                fail_value("Related conditions require an authorized path")
            # Start with exactly one row. The outer lateral join retains the NULL
            # bucket for roots with no visible target, just as the aggregate does.
            source, columns = related_columns(
                select(literal(1)).subquery(), {scope.path: scope}, None, tables
            )
            predicate = _leaf(filter_, table, selection, tables, columns[scope.path])
            compiled.append(
                select(literal(1)).select_from(source).where(predicate).exists()
            )
        else:
            compiled.append(_leaf(filter_, table, selection, tables))
    return tuple(compiled)


def _leaf(
    filter_: RecordFilter,
    table: Table,
    selection: RecordSelection | None,
    tables: QueryTables,
    column: ColumnElement[object] | None = None,
) -> ColumnElement[bool]:
    if isinstance(filter_, DynamicFilter):
        return dynamic_predicate(filter_, table, selection, tables=tables, left=column)
    if isinstance(filter_, RelationFilter):
        return relation_filter_predicate(filter_, selection, tables=tables)
    column = record_field_column(table, filter_.field) if column is None else column
    values = filter_.values if isinstance(filter_, InFilter) else ()
    right = None if isinstance(filter_, (InFilter, IsNullFilter)) else filter_.value
    return scalar_predicate(
        filter_.operator,
        column,
        literal(right, type_=column.type),
        lambda: column.in_(values) if values else false(),
    )


def compile_record_search(
    *, table: Table, fields: Sequence[str], search: str | None
) -> ColumnElement[bool] | None:
    if search is None:
        return None
    if not fields:
        return false()
    pattern = _contains_pattern(search)
    return or_(
        *(
            record_field_column(table, field).ilike(pattern, escape="\\")
            for field in fields
        )
    )
