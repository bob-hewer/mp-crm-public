"Authenticated operator endpoints. No raw queue, payload logs or arbitrary handlers."

from typing import Annotated
from uuid import UUID

from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter, Depends, Request

from mp_crm.api.execution_schemas import (
    AuditQueryParameters,
    CalculationRebuildRequest,
    CancelJobRequest,
    GeneratedFieldFillRequest,
    RecordUpdateJobRequest,
)
from mp_crm.api.execution_services import ExecutionHttpServices
from mp_crm.records.operation_scope import record_operation

router = APIRouter(
    prefix="/api/operations", tags=["Execution and audit"], route_class=DishkaRoute
)


@router.post("/jobs/calculation-rebuilds")
async def enqueue_calculation(
    payload: CalculationRebuildRequest,
    request: Request,
    services: FromDishka[ExecutionHttpServices],
) -> dict[str, object]:
    result = await services.boundary.execute(
        request,
        lambda actor: services.calculations.enqueue_calculation(
            actor,
            payload.object_key,
            payload.field_key,
            run_automations=payload.run_automations,
            idempotency_key=payload.idempotency_key,
        ),
        mutation=True,
    )
    return {"created": result.created, "job": result.job.public()}


@router.post("/jobs/generated-field-fills")
async def enqueue_generated_field_fill(
    payload: GeneratedFieldFillRequest,
    request: Request,
    services: FromDishka[ExecutionHttpServices],
) -> dict[str, object]:
    with record_operation(frozenset({payload.object_key})):
        result = await services.boundary.execute(
            request,
            lambda actor: services.generated_fields.enqueue(
                actor,
                payload.object_key,
                payload.field_key,
                idempotency_key=payload.idempotency_key,
            ),
            mutation=True,
        )
    return {"created": result.created, "job": result.job.public()}


@router.get("/audit")
async def audit_page(
    request: Request,
    services: FromDishka[ExecutionHttpServices],
    query: Annotated[AuditQueryParameters, Depends()],
) -> dict[str, object]:
    entries = await services.boundary.execute(
        request,
        lambda actor: services.audit.page(
            actor,
            limit=query.limit,
            offset=query.offset,
            object_key=query.object_key,
            record_id=query.record_id,
        ),
    )
    return {"items": list(entries)}


@router.get("/jobs")
async def job_page(
    request: Request,
    services: FromDishka[ExecutionHttpServices],
    limit: int = 50,
    offset: int = 0,
) -> dict[str, object]:
    jobs = await services.boundary.execute(
        request, lambda actor: services.jobs.list(actor, limit=limit, offset=offset)
    )
    return {"items": list(jobs)}


@router.get("/jobs/diagnostics")
async def job_diagnostics(
    request: Request, services: FromDishka[ExecutionHttpServices]
) -> dict[str, object]:
    return await services.boundary.execute(request, services.jobs.diagnostics)


@router.get("/jobs/{job_id}")
async def get_job(
    job_id: UUID, request: Request, services: FromDishka[ExecutionHttpServices]
) -> dict[str, object]:
    job = await services.boundary.execute(
        request, lambda actor: services.jobs.get(actor, job_id)
    )
    return job.public()


@router.post("/jobs/record-updates")
async def enqueue_update(
    payload: RecordUpdateJobRequest,
    request: Request,
    services: FromDishka[ExecutionHttpServices],
) -> dict[str, object]:
    result = await services.boundary.execute(
        request,
        lambda actor: services.jobs.enqueue_update(
            actor,
            payload.job_payload(),
            idempotency_key=payload.idempotency_key,
            run_at=payload.run_at,
        ),
        mutation=True,
    )
    return {"created": result.created, "job": result.job.public()}


@router.post("/jobs/{job_id}/cancel")
async def cancel_job(
    job_id: UUID,
    payload: CancelJobRequest,
    request: Request,
    services: FromDishka[ExecutionHttpServices],
) -> dict[str, object]:
    result = await services.boundary.execute(
        request,
        lambda actor: services.jobs.cancel(actor, job_id, payload.expected_version),
        mutation=True,
    )
    return result.public()


@router.get("/jobs/{job_id}/attempts")
async def job_attempts(
    job_id: UUID, request: Request, services: FromDishka[ExecutionHttpServices]
) -> dict[str, object]:
    items = await services.boundary.execute(
        request, lambda actor: services.jobs.attempts(actor, job_id)
    )
    return {"items": list(items)}


@router.post("/jobs/{job_id}/retry")
async def retry_job(
    job_id: UUID,
    payload: CancelJobRequest,
    request: Request,
    services: FromDishka[ExecutionHttpServices],
) -> dict[str, object]:
    result = await services.boundary.execute(
        request,
        lambda actor: services.jobs.retry(actor, job_id, payload.expected_version),
        mutation=True,
    )
    return result.public()
