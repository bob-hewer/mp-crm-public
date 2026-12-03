"""Task attention and flow metrics using the same conditions as the record list."""

from datetime import UTC, date, datetime, time, timedelta
from typing import Literal
from uuid import UUID
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.orm.presentation.analytics_repository import AnalyticsRepository
from mp_crm.presentation.analytics_queries import AnalyticsQueries
from mp_crm.presentation.calendar_values import timezone_name
from mp_crm.records.dynamic_values import dynamic_operand
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.models import ObjectDefinition

MAX_REQUEST_FILTERS = 20
MAX_PERIODS = 100

Metric = Literal["overdue", "blocked", "waiting", "arrived", "completed"]
Bucket = Literal["day", "week", "month"]


class TaskMetricRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    metric: Metric
    filters: list[object] = Field(default_factory=list[object], max_length=20)
    start_at: datetime | None = Field(default=None, alias="startAt")
    end_at: datetime | None = Field(default=None, alias="endAt")
    as_of: datetime | None = Field(default=None, alias="asOf")
    bucket: Bucket = "month"
    time_zone: str = Field(default="UTC", alias="timeZone", max_length=100)


def _stamp(value: datetime) -> datetime:
    if value.tzinfo is None:
        fail_value("Task metric boundaries require an explicit time zone")
    return value.astimezone(UTC)


def _condition(field: str, op: str, value: object) -> dict[str, object]:
    return {"field": field, "op": op, "value": value}


def point_filters(base: list[object], conditions: list[object]) -> list[object]:
    combined = [*base, *conditions]
    return (
        combined
        if len(combined) <= MAX_REQUEST_FILTERS
        else [{"logic": "and", "filters": combined}]
    )


def freeze_clock(
    nodes: list[object], at: datetime, definition: ObjectDefinition
) -> list[object]:
    result: list[object] = []
    for node in nodes:
        if not is_string_object(node):
            result.append(node)
            continue
        children = node.get("filters")
        if is_object_array(children):
            result.append({**node, "filters": freeze_clock(children, at, definition)})
            continue
        operand = dynamic_operand(node.get("value"))
        if operand and operand.context == "current_year":
            field = str(node["field"])
            zone = ZoneInfo(operand.time_zone)
            year = at.astimezone(zone).year
            lower = datetime(year, 1, 1, tzinfo=zone)
            upper = datetime(year + 1, 1, 1, tzinfo=zone)
            bounds = [
                x.date().isoformat()
                if readable_field(definition, field).value_type == "date"
                else x.isoformat()
                for x in (lower, upper)
            ]
            inside = node.get("op") == "eq"
            result.append(
                {
                    "logic": "and" if inside else "or",
                    "filters": [
                        _condition(field, "gte" if inside else "lt", bounds[0]),
                        _condition(field, "lt" if inside else "gte", bounds[1]),
                    ],
                }
            )
        elif operand and operand.context in {"current_date", "current_datetime"}:
            stamp = at.astimezone(ZoneInfo(operand.time_zone))
            result.append(
                {
                    **node,
                    "value": stamp.date().isoformat()
                    if operand.context == "current_date"
                    else stamp.isoformat(),
                }
            )
        else:
            result.append(node)
    return result


def attention(metric: Metric, at: datetime) -> list[object]:
    result: list[object] = [_condition("completed", "eq", value=False)]
    if metric == "waiting":
        result.append(_condition("workflowStatus", "in", ["approval", "form"]))
    elif metric == "blocked":
        result.append({"field": "predecessors", "op": "has_blocking"})
    else:
        result.append(
            {
                "logic": "or",
                "filters": [
                    _condition("dueAt", "lt", at.isoformat()),
                    {
                        "logic": "and",
                        "filters": [
                            {"field": "dueAt", "op": "is_null"},
                            _condition("scheduledEndAt", "lt", at.isoformat()),
                        ],
                    },
                ],
            }
        )
    return result


def period(field: str, start: datetime, end: datetime) -> list[object]:
    return [
        _condition(field, "gte", start.isoformat()),
        _condition(field, "lt", end.isoformat()),
    ]


def periods(
    start: datetime, end: datetime, bucket: Bucket, zone: ZoneInfo
) -> list[tuple[date, datetime, datetime]]:
    day = start.astimezone(zone).date()
    if bucket == "week":
        day -= timedelta(days=day.weekday())
    elif bucket == "month":
        day = day.replace(day=1)
    result: list[tuple[date, datetime, datetime]] = []
    while (boundary := datetime.combine(day, time.min, zone).astimezone(UTC)) < end:
        if len(result) >= MAX_PERIODS:
            fail_value("Choose a period containing at most 100 groups")
        next_day = (
            (day.replace(day=28) + timedelta(days=4)).replace(day=1)
            if bucket == "month"
            else day + timedelta(days=7 if bucket == "week" else 1)
        )
        next_boundary = datetime.combine(next_day, time.min, zone).astimezone(UTC)
        result.append((day, max(start, boundary), min(end, next_boundary)))
        day = next_day
    return result


class TaskMetrics:
    def __init__(
        self,
        uow: IUnitOfWork,
        queries: AnalyticsQueries,
        repository: AnalyticsRepository,
    ) -> None:
        self.uow, self.queries, self.repository = uow, queries, repository

    async def query(self, actor: UUID, request: TaskMetricRequest) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            stamp = _stamp(request.as_of) if request.as_of else datetime.now(UTC)
            base = request.filters
            if base:
                decision, _ = await self.queries.plan(actor, "Task", base)
                base = freeze_clock(base, stamp, decision.definition)
            if request.metric in {"arrived", "completed"}:
                items = await self._flow(actor, request, base)
            else:
                filters = point_filters(base, attention(request.metric, stamp))
                _, plan = await self.queries.plan(actor, "Task", filters)
                count = await self.repository.task_count(plan)
                items = [{"group": None, "value": count, "filters": filters}]
            return {"items": items, "asOf": stamp.isoformat()}

        return await self.uow.execute(operation, read=True)

    async def _flow(
        self, actor: UUID, request: TaskMetricRequest, base: list[object]
    ) -> list[dict[str, object]]:
        if not request.start_at or not request.end_at:
            fail_value("Supply the start and end of the task flow period")
        start, end = _stamp(request.start_at), _stamp(request.end_at)
        if end <= start:
            fail_value("The task flow period must be positive")
        zone = ZoneInfo(timezone_name(request.time_zone))
        windows = periods(start, end, request.bucket, zone)
        field = "createdAt" if request.metric == "arrived" else "completedAt"

        if request.metric == "completed":
            base.extend(
                [
                    _condition("completed", "eq", value=True),
                    {
                        "logic": "or",
                        "filters": [
                            {"field": "taskOutcome", "op": "is_null"},
                            _condition("taskOutcome", "ne", "failure"),
                        ],
                    },
                ]
            )
        _, plan = await self.queries.plan(
            actor, "Task", point_filters(base, period(field, start, end))
        )
        counts = await self.repository.task_period_counts(
            plan, field, request.bucket, zone.key
        )
        return [
            {
                "group": day.isoformat(),
                "startAt": a.isoformat(),
                "endAt": b.isoformat(),
                "value": counts.get(day, 0),
                "filters": point_filters(base, period(field, a, b)),
            }
            for day, a, b in windows
        ]
