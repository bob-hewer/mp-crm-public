"""Aggregate immutable visits in SQL, with no bounded history UI adapter."""

from datetime import datetime
from decimal import Decimal

from sqlalchemy import distinct, func, literal, select

from mp_crm.orm import SqlAlchemyUnitOfWork
from mp_crm.orm.pipelines import history
from mp_crm.orm.record_filter_compiler import compile_record_filters
from mp_crm.orm.record_selection import selection_predicate
from mp_crm.presentation.pipeline_metric import PipelineMetricSpec
from mp_crm.records.codec import encode
from mp_crm.records.query import RecordQueryPlan
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table


class PipelineMetricRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork, registry: Registry) -> None:
        self._uow, self._registry = uow, registry

    async def query(
        self,
        plan: RecordQueryPlan,
        spec: PipelineMetricSpec,
        pipeline_field: str,
        snapshot: datetime,
    ) -> dict[str, object]:
        table = await self._registry.table(self._uow.session, plan.definition)
        authorized = (
            select(identity_table.c.id)
            .select_from(
                identity_table.join(table, table.c.record_id == identity_table.c.id)
            )
            .where(
                identity_table.c.object_id == plan.definition.id,
                identity_table.c.deleted_at.is_(None),
                table.c[pipeline_field] == str(spec.pipeline_id),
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
        ).cte("metric_records")
        visits = (
            select(
                history,
                func.lead(history.c.entered_at)
                .over(
                    partition_by=history.c.record_id,
                    order_by=(history.c.entered_at, history.c.id),
                )
                .label("exited_at"),
            )
            .join(authorized, authorized.c.id == history.c.record_id)
            .where(
                history.c.object_key == plan.definition.key,
                history.c.pipeline_id == spec.pipeline_id,
                history.c.entered_at <= snapshot,
            )
        ).cte("metric_visits")
        coverage = (
            (
                await self._uow.session.execute(
                    select(
                        func.count(distinct(visits.c.record_id)).label("tracked"),
                        func.count(distinct(visits.c.record_id))
                        .filter(visits.c.source == "activation")
                        .label("baselines"),
                        func.max(visits.c.entered_at)
                        .filter(visits.c.source == "activation")
                        .label("latest_baseline"),
                        func.min(visits.c.entered_at).label("tracked_from"),
                        (
                            select(func.count())
                            .select_from(authorized)
                            .scalar_subquery()
                        ).label("records"),
                    )
                )
            )
            .mappings()
            .one()
        )
        duration = func.greatest(
            0,
            func.extract(
                "epoch",
                func.coalesce(visits.c.exited_at, literal(snapshot))
                - visits.c.entered_at,
            ),
        )
        measure = (
            func.count().filter(visits.c.transition_id.is_not(None))
            if spec.operation == "transition_count"
            else func.avg(duration).filter(visits.c.source != "activation")
            if spec.operation == "stage_duration_avg"
            else func.sum(duration).filter(visits.c.source != "activation")
        )
        group = visits.c.to_stage_id
        statement = select(
            measure.label("value"),
            func.count().label("visits"),
            func.count().filter(visits.c.exited_at.is_(None)).label("open"),
            func.count().filter(visits.c.source == "activation").label("unknown"),
            *((group.label("group"),) if spec.group_by_stage else ()),
        )
        if spec.from_at:
            statement = statement.where(visits.c.entered_at >= spec.from_at)
        if spec.to_at:
            statement = statement.where(visits.c.entered_at < spec.to_at)
        if spec.stage_id:
            statement = statement.where(group == spec.stage_id)
        if spec.group_by_stage:
            statement = statement.group_by(group).order_by(group)
        rows = (await self._uow.session.execute(statement)).mappings().all()
        available = int(coverage["tracked"]) > 0
        latest_baseline: datetime | None = coverage["latest_baseline"]
        complete = int(coverage["records"]) == int(coverage["tracked"]) and (
            latest_baseline is None
            or (spec.from_at is not None and spec.from_at >= latest_baseline)
        )
        items: list[dict[str, object]] = []
        for row in rows:
            value: object = row["value"]
            items.append(
                {
                    "group": str(row["group"]) if spec.group_by_stage else None,
                    "value": (str(value) if isinstance(value, int) else encode(value))
                    if available
                    and isinstance(value, (int, Decimal))
                    and (int(row["visits"]) > 0 or complete)
                    and (
                        spec.operation != "transition_count"
                        or value != 0
                        or int(row["unknown"]) == 0
                    )
                    else None,
                    "rows": int(row["visits"]),
                    "nonNull": int(row["visits"]) - int(row["unknown"]),
                    "openVisits": int(row["open"]),
                    "unknownVisits": int(row["unknown"]),
                }
            )
        return {
            "items": items,
            "truncated": False,
            "historyAvailable": available,
            "historyComplete": complete,
            "recordCount": int(coverage["records"]),
            "trackedRecords": int(coverage["tracked"]),
            "baselineRecords": int(coverage["baselines"]),
            "trackedFrom": coverage["tracked_from"].isoformat()
            if coverage["tracked_from"]
            else None,
        }
