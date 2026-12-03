"""Read scoped view IDs/counts with SQL before pagination; hydrate elsewhere."""

from typing import TYPE_CHECKING, cast

from sqlalchemy import func, or_, select, text

from mp_crm.orm.presentation.query_builder import (
    aggregate_expression,
    calendar_predicate,
    constraints,
    ranked_from,
    ranked_ids,
)
from mp_crm.orm.presentation.tables import positions
from mp_crm.orm.record_fields import record_field_column
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.calendar_values import CalendarRange
from mp_crm.presentation.query_models import ColumnSummary, SelectedIds
from mp_crm.presentation.specs import CalendarSpec
from mp_crm.records.errors import fail_value
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from uuid import UUID


MAX_STATUS_GROUPS = 1000


MAX_CALENDAR_EVENTS = 5000


class ViewQueries:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self._uow = uow
        self._registry = registry

    async def validate_timezone(self, name: str) -> None:
        if name in {"UTC", "local"}:
            return
        result = await self._uow.session.scalar(
            text("SELECT EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = :name)"),
            {"name": name},
        )
        if result is not True:
            fail_value("Unknown calendar timeZone")

    async def kanban_columns(
        self,
        query: RecordQueryPlan,
        status: str,
        aggregate: str | None,
        operation: str = "sum",
    ) -> tuple[ColumnSummary, ...]:
        table = await self._registry.table(self._uow.session, query.definition)
        columns = [table.c[status].label("option"), func.count().label("count")]
        if aggregate is not None:
            total = aggregate_expression(
                record_field_column(table, aggregate),
                operation,
                zero_empty=operation in {"sum", "count"},
            )
            columns.append(total.label("total"))
        statement = (
            select(*columns)
            .select_from(
                identity_table.join(table, table.c.record_id == identity_table.c.id)
            )
            .where(
                *constraints(
                    query, table, tables=self._registry.query_tables(self._uow.session)
                )
            )
            .group_by(table.c[status])
            .order_by(table.c[status].asc().nulls_first())
            .limit(1001)
        )
        rows = tuple((await self._uow.session.execute(statement)).mappings())
        if len(rows) > MAX_STATUS_GROUPS:
            fail_value("Too many distinct kanban columns")
        return tuple(
            ColumnSummary(
                row["option"], int(row["count"]), row["total"] if aggregate else None
            )
            for row in rows
        )

    async def kanban_ids(
        self,
        query: RecordQueryPlan,
        status: str,
        option: str | None,
        limit: int,
        offset: int,
    ) -> SelectedIds:
        table = await self._registry.table(self._uow.session, query.definition)
        statement = ranked_ids(
            query,
            table,
            status,
            option,
            tables=self._registry.query_tables(self._uow.session),
        )
        if query.sort_field:
            column = record_field_column(table, query.sort_field)
            order = column.desc() if query.sort_direction == "desc" else column.asc()
            statement = statement.order_by(None).order_by(
                order.nulls_last(), identity_table.c.id
            )
        statement = statement.limit(limit + 1).offset(offset)
        ids = tuple(
            value for value in (await self._uow.session.execute(statement)).scalars()
        )
        return SelectedIds(ids[:limit], len(ids) > limit)

    async def kanban_board_ids(
        self,
        query: RecordQueryPlan,
        status: str,
        options: tuple[str | None, ...],
        limit: int,
    ) -> dict[str | None, SelectedIds]:
        if not options:
            return {}
        table = await self._registry.table(self._uow.session, query.definition)
        ordering = (
            (
                (
                    record_field_column(table, query.sort_field).desc()
                    if query.sort_direction == "desc"
                    else record_field_column(table, query.sort_field).asc()
                ).nulls_last(),
                identity_table.c.id,
            )
            if query.sort_field
            else (
                positions.c.rank_value.asc().nulls_last(),
                identity_table.c.created_at,
                identity_table.c.id,
            )
        )
        eligible = table.c[status].in_(
            [option for option in options if option is not None]
        )
        if None in options:
            eligible = or_(eligible, table.c[status].is_(None))
        ranked = (
            select(
                identity_table.c.id,
                table.c[status].label("option"),
                func.row_number()
                .over(partition_by=table.c[status], order_by=ordering)
                .label("position"),
            )
            .select_from(ranked_from(query.definition, table, status))
            .where(
                *constraints(
                    query, table, tables=self._registry.query_tables(self._uow.session)
                ),
                eligible,
            )
            .subquery()
        )
        statement = (
            select(ranked.c.id, ranked.c.option)
            .where(ranked.c.position <= limit + 1)
            .order_by(ranked.c.option.asc().nulls_first(), ranked.c.position)
        )
        groups: dict[str | None, list[UUID]] = {option: [] for option in options}
        for row in (await self._uow.session.execute(statement)).mappings():
            groups[row["option"]].append(row["id"])
        return {
            key: SelectedIds(tuple(ids[:limit]), len(ids) > limit)
            for key, ids in groups.items()
        }

    async def calendar_ids(
        self, query: RecordQueryPlan, spec: CalendarSpec, interval: CalendarRange
    ) -> SelectedIds:
        await self.validate_timezone(interval.timezone)
        table = await self._registry.table(self._uow.session, query.definition)
        statement = (
            select(identity_table.c.id)
            .select_from(
                identity_table.join(table, table.c.record_id == identity_table.c.id)
            )
            .where(
                *constraints(
                    query, table, tables=self._registry.query_tables(self._uow.session)
                ),
                calendar_predicate(query.definition, table, spec, interval),
            )
            .order_by(table.c[spec.start_field], identity_table.c.id)
            .limit(MAX_CALENDAR_EVENTS + 1)
        )
        ids = tuple(
            cast("UUID", value)
            for value in (await self._uow.session.execute(statement)).scalars()
        )
        if len(ids) > MAX_CALENDAR_EVENTS:
            fail_value(
                "Calendar contains more than 5000 matching events; narrow the interval"
            )
        return SelectedIds(ids)
