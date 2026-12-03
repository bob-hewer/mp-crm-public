"""Native SQL for calendar intervals and kanban ordering after row ACL."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import (
    DateTime,
    and_,
    case,
    cast,
    func,
    literal,
    or_,
    select,
    type_coerce,
)
from sqlalchemy.sql.sqltypes import Text

from mp_crm.orm.presentation.tables import positions
from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.record_filter_compiler import (
    compile_record_filters,
    compile_record_search,
)
from mp_crm.orm.record_selection import selection_predicate
from mp_crm.records.errors import fail_value
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    from sqlalchemy import Table
    from sqlalchemy.sql.elements import ColumnElement
    from sqlalchemy.sql.selectable import Join, Select

    from mp_crm.presentation.calendar_values import CalendarRange
    from mp_crm.presentation.specs import CalendarSpec
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.query import RecordQueryPlan


def aggregate_expression(
    operand: ColumnElement[object], operation: str, *, zero_empty: bool = False
) -> ColumnElement[object]:
    """Shared native aggregate operations; callers own the empty-set policy."""
    functions = {
        "count": func.count,
        "sum": func.sum,
        "avg": func.avg,
        "min": func.min,
        "max": func.max,
    }
    function = functions.get(operation)
    if function is None:
        fail_value("Unsupported aggregate operation")
    value = function(operand)
    return func.coalesce(value, 0) if zero_empty else value


def constraints(
    query: RecordQueryPlan,
    table: Table,
    *,
    tables: QueryTables | None = None,
) -> tuple[ColumnElement[bool], ...]:
    tables = tables or QueryTables()
    search = compile_record_search(
        table=table, fields=query.search_fields, search=query.search
    )
    return (
        identity_table.c.object_id == query.definition.id,
        identity_table.c.deleted_at.is_(None),
        selection_predicate(query.definition, query.selection, tables=tables),
        *compile_record_filters(
            table=table, filters=query.filters, selection=query.selection, tables=tables
        ),
        *((search,) if search is not None else ()),
    )


def column_match(table: Table, status: str, option: str | None) -> ColumnElement[bool]:
    return table.c[status].is_(None) if option is None else table.c[status] == option


def ranked_from(definition: ObjectDefinition, table: Table, status: str) -> Join:
    key = case(
        (table.c[status].is_(None), literal("u")),
        else_=literal("v:") + cast(table.c[status], Text()),
    )
    return identity_table.join(
        table, table.c.record_id == identity_table.c.id
    ).outerjoin(
        positions,
        and_(
            positions.c.object_id == definition.id,
            positions.c.record_id == identity_table.c.id,
            positions.c.status_field_id == definition.field(status).id,
            positions.c.column_key == key,
        ),
    )


def ranked_ids(
    query: RecordQueryPlan,
    table: Table,
    status: str,
    option: str | None,
    *,
    tables: QueryTables | None = None,
) -> Select[tuple[UUID]]:
    return (
        select(identity_table.c.id)
        .select_from(ranked_from(query.definition, table, status))
        .where(
            *constraints(query, table, tables=tables),
            column_match(table, status, option),
        )
        .order_by(
            positions.c.rank_value.asc().nulls_last(),
            identity_table.c.created_at,
            identity_table.c.id,
        )
    )


def calendar_end(table: Table, spec: CalendarSpec) -> ColumnElement[datetime]:
    end = table.c[spec.end_field] if spec.end_field else literal(None)
    if spec.duration_field:
        duration = table.c[spec.duration_field]
        derived = table.c[spec.start_field] + func.make_interval(
            0, 0, 0, 0, 0, 0, duration
        )
        end = func.coalesce(end, derived)
    return type_coerce(end, DateTime(timezone=True))


def calendar_predicate(
    definition: ObjectDefinition,
    table: Table,
    spec: CalendarSpec,
    interval: CalendarRange,
) -> ColumnElement[bool]:
    start = table.c[spec.start_field]
    if definition.field(spec.start_field).type == "date":
        if spec.end_field is None:
            message = "Date calendar requires an end field"
            raise ValueError(message)
        end = table.c[spec.end_field]
        # Stored inclusive dates overlap the client's half-open date range.
        return and_(
            start.is_not(None),
            end.is_not(None),
            end >= start,
            start < interval.end_date,
            end >= interval.start_date,
        )
    end = calendar_end(table, spec)
    return and_(
        start.is_not(None),
        start < interval.end,
        or_(
            and_(end.is_not(None), end > start, end > interval.start),
            and_(end.is_(None), start >= interval.start),
        ),
    )
