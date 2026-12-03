"""One SQL aggregate over the canonical authorized record query plan."""

from datetime import date
from typing import TYPE_CHECKING, cast

from sqlalchemy import false, func, or_, select
from sqlalchemy.sql.elements import ColumnElement

from mp_crm.orm import SqlAlchemyUnitOfWork
from mp_crm.orm.collaboration.tables import feed
from mp_crm.orm.presentation.query_builder import aggregate_expression, constraints
from mp_crm.orm.record_fields import record_field_column
from mp_crm.orm.record_filter_compiler import compile_record_filters
from mp_crm.orm.record_selection import selection_predicate
from mp_crm.orm.related_field_projection import related_columns
from mp_crm.records.codec import encode
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.registry import Registry
from mp_crm.records.selection import DynamicValueScope
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from mp_crm.records.models import ScalarValue

MAX_GROUPS = 100


def _group_value(value: object) -> str | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return "true" if value else "false"
    return str(encode(cast("ScalarValue", value)))


class AnalyticsRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self._uow, self._registry = uow, registry

    async def aggregate(
        self,
        plan: RecordQueryPlan,
        aggregate: str,
        field: str | None,
        group_by: str | None,
        related: dict[str, DynamicValueScope] | None = None,
    ) -> dict[str, object]:
        table = await self._registry.table(self._uow.session, plan.definition)
        source, projected = related_columns(
            identity_table.join(table, table.c.record_id == identity_table.c.id),
            related or {},
            field,
            self._registry.query_tables(self._uow.session),
        )

        def column(key: str) -> ColumnElement[object]:
            return (
                projected[key] if key in projected else record_field_column(table, key)
            )

        operand = column(field) if field else identity_table.c.id
        measure = aggregate_expression(operand, aggregate).label("value")
        group = column(group_by) if group_by else None
        statement = (
            select(
                measure,
                func.count().label("rows"),
                func.count(operand).label("non_null"),
                *((group.label("group"),) if group is not None else ()),
            )
            .select_from(source)
            .where(
                *constraints(
                    plan, table, tables=self._registry.query_tables(self._uow.session)
                )
            )
        )
        if group is not None:
            statement = (
                statement.group_by(group)
                .order_by(group.asc().nulls_last())
                .limit(MAX_GROUPS + 1)
            )
        rows = (await self._uow.session.execute(statement)).mappings().all()
        items: list[dict[str, object]] = []
        for row in rows[:MAX_GROUPS]:
            value: object = row["value"]
            items.append(
                {
                    "group": _group_value(row["group"]) if group_by else None,
                    "value": str(value)
                    if isinstance(value, int)
                    else encode(cast("ScalarValue", value)),
                    "rows": int(row["rows"]),
                    "nonNull": int(row["non_null"]),
                }
            )
        return {"items": items, "truncated": len(rows) > MAX_GROUPS}

    async def activity(
        self, plan: RecordQueryPlan, readable_fields: dict[str, str]
    ) -> list[dict[str, object]]:
        table = await self._registry.table(self._uow.session, plan.definition)
        statement = (
            select(
                feed.c.sequence,
                feed.c.record_id,
                feed.c.created_at,
                feed.c.event_type,
                feed.c.changes,
            )
            .select_from(
                feed.join(identity_table, identity_table.c.id == feed.c.record_id).join(
                    table, table.c.record_id == identity_table.c.id
                )
            )
            .where(
                feed.c.object_id == plan.definition.id,
                identity_table.c.deleted_at.is_(None),
                or_(
                    false(),
                    *(
                        feed.c.changes[key]["fieldId"].astext == identity
                        for key, identity in readable_fields.items()
                    ),
                ),
                selection_predicate(
                    plan.definition,
                    plan.selection,
                    tables=self._registry.query_tables(self._uow.session),
                ),
                *compile_record_filters(
                    table=table,
                    filters=plan.filters,
                    selection=plan.selection,
                    tables=self._registry.query_tables(self._uow.session),
                ),
            )
            .order_by(feed.c.sequence.desc())
            .limit(50)
        )
        return [
            dict(row) for row in (await self._uow.session.execute(statement)).mappings()
        ]

    async def task_count(self, plan: RecordQueryPlan) -> int:
        table = await self._registry.table(self._uow.session, plan.definition)
        query = (
            select(func.count())
            .select_from(
                identity_table.join(table, table.c.record_id == identity_table.c.id)
            )
            .where(
                *constraints(
                    plan, table, tables=self._registry.query_tables(self._uow.session)
                )
            )
        )
        return int(await self._uow.session.scalar(query) or 0)

    async def task_period_counts(
        self, plan: RecordQueryPlan, field: str, bucket: str, zone: str
    ) -> dict[date, int]:
        table = await self._registry.table(self._uow.session, plan.definition)
        stamp = (
            identity_table.c.created_at if field == "createdAt" else table.c.completedAt
        )
        group = func.date_trunc(bucket, func.timezone(zone, stamp))
        query = (
            select(group, func.count())
            .select_from(
                identity_table.join(table, table.c.record_id == identity_table.c.id)
            )
            .where(
                *constraints(
                    plan, table, tables=self._registry.query_tables(self._uow.session)
                )
            )
            .group_by(group)
        )
        return {
            day.date(): int(count)
            for day, count in await self._uow.session.execute(query)
        }
