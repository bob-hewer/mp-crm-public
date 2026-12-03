"""Pipeline metrics share the generic authorized analytic selection."""

from uuid import UUID

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.presentation.pipeline_metric_repository import PipelineMetricRepository
from mp_crm.pipelines.store import PipelineStore
from mp_crm.presentation.analytics_queries import AnalyticsQueries
from mp_crm.presentation.pipeline_metric import PipelineMetricSpec, pipeline_snapshot
from mp_crm.records.errors import fail_value


class PipelineMetricQueries:
    def __init__(
        self,
        uow: IUnitOfWork,
        analytics: AnalyticsQueries,
        store: PipelineStore,
        repository: PipelineMetricRepository,
    ) -> None:
        self._uow, self._analytics, self._store, self._repository = (
            uow,
            analytics,
            store,
            repository,
        )

    async def query(
        self,
        actor: UUID,
        key: str,
        spec: PipelineMetricSpec,
        filters: list[object],
        scope: tuple[str, UUID, str | None] | None = None,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision, plan = await self._analytics.plan(actor, key, filters, scope)
            _, config = await self._store.get(key)
            pipeline = next(
                (item for item in config.pipelines if item.id == spec.pipeline_id), None
            )
            if pipeline is None or (
                spec.stage_id is not None
                and all(stage.id != spec.stage_id for stage in pipeline.stages)
            ):
                fail_value("Pipeline or stage is unavailable")
            required = [
                config.status_field,
                config.pipeline_field,
                config.entered_at_field,
            ]
            if spec.operation != "transition_count":
                required.append(config.duration_field)
            if any(not decision.field_readable(field) for field in required):
                raise AccessDeniedError
            snapshot = pipeline_snapshot()
            result = await self._repository.query(
                plan, spec, config.pipeline_field, snapshot
            )
            return result | {
                "snapshot": snapshot.isoformat(),
                "cohort": {
                    "from": spec.from_at.isoformat() if spec.from_at else None,
                    "to": spec.to_at.isoformat() if spec.to_at else None,
                    "timeZone": "UTC",
                    "basis": "entered_at",
                    "endExclusive": True,
                },
                "unit": "count" if spec.operation == "transition_count" else "seconds",
                "operation": spec.operation,
                "stageLabels": {
                    str(stage.id): stage.label for stage in pipeline.stages
                },
                "stageOrder": [
                    str(stage.id)
                    for stage in sorted(
                        pipeline.stages, key=lambda stage: (stage.order, stage.key)
                    )
                ],
                "dependencies": sorted({key} | ({scope[0]} if scope else set())),
            }

        return await self._uow.execute(operation, read=True)
