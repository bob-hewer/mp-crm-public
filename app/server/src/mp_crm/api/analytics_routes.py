"""Analytics transport through the authenticated session transaction boundary."""

from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from mp_crm.api.record_services import RecordHttpServices
from mp_crm.presentation.analytics_queries import AnalyticsQueries
from mp_crm.presentation.pipeline_metric import PipelineMetricSpec
from mp_crm.presentation.pipeline_metric_queries import PipelineMetricQueries
from mp_crm.presentation.task_metrics import TaskMetricRequest, TaskMetrics

router = APIRouter(prefix="/api/analytics", tags=["Analytics"], route_class=DishkaRoute)


class AnalyticsScope(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    object_key: str = Field(alias="objectKey")
    record_id: UUID = Field(alias="recordId")
    relation_field: str | None = Field(default=None, alias="relationField")


class AggregateRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    aggregate: str = "count"
    field: str | None = None
    group_by: str | None = Field(default=None, alias="groupBy")
    filters: list[object] = Field(default_factory=list[object], max_length=20)
    scope: AnalyticsScope | None = None


class PipelineMetricRequest(PipelineMetricSpec):
    filters: list[object] = Field(default_factory=list[object], max_length=20)
    scope: AnalyticsScope | None = None


class ActivityRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    filters: list[object] = Field(default_factory=list[object], max_length=20)


@router.post("/{object_key}/aggregate")
async def aggregate(
    object_key: str,
    payload: AggregateRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    analytics: FromDishka[AnalyticsQueries],
) -> dict[str, object]:
    scope = payload.scope
    return await services.boundary.execute(
        request,
        lambda actor: analytics.aggregate(
            actor,
            object_key,
            payload.aggregate,
            payload.field,
            payload.group_by,
            payload.filters,
            None
            if scope is None
            else (scope.object_key, scope.record_id, scope.relation_field),
        ),
        record_objects=None
        if any("." in key for key in (payload.field or "", payload.group_by or ""))
        else frozenset({object_key} | ({scope.object_key} if scope else set())),
        mutation=True,
        read=True,
    )


@router.post("/{object_key}/activity")
async def activity(
    object_key: str,
    payload: ActivityRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    analytics: FromDishka[AnalyticsQueries],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: analytics.activity(actor, object_key, payload.filters),
        record_objects=frozenset({object_key}),
        mutation=True,
        read=True,
    )


@router.post("/{object_key}/pipeline")
async def pipeline_metric(
    object_key: str,
    payload: PipelineMetricRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    metrics: FromDishka[PipelineMetricQueries],
) -> dict[str, object]:
    scope = payload.scope
    spec = PipelineMetricSpec.model_validate(
        payload.model_dump(by_alias=True, exclude={"filters", "scope"})
    )
    return await services.boundary.execute(
        request,
        lambda actor: metrics.query(
            actor,
            object_key,
            spec,
            payload.filters,
            None
            if scope is None
            else (scope.object_key, scope.record_id, scope.relation_field),
        ),
        record_objects=frozenset(
            {object_key} | ({scope.object_key} if scope else set())
        ),
        mutation=True,
        read=True,
    )


@router.post("/Task/planning-metric")
async def planning_metric(
    payload: TaskMetricRequest,
    request: Request,
    services: FromDishka[RecordHttpServices],
    metrics: FromDishka[TaskMetrics],
) -> dict[str, object]:
    return await services.boundary.execute(
        request,
        lambda actor: metrics.query(actor, payload),
        record_objects=frozenset({"Task"}),
        mutation=True,
        read=True,
    )
