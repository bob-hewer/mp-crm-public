"""Durable pending field markers and jobs share the source mutation transaction."""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING
from uuid import UUID

from sqlalchemy import Column, ForeignKey, Table, Uuid, func, select
from sqlalchemy.dialects.postgresql import insert

from mp_crm.calculations.errors import CalculationLimitError
from mp_crm.core.execution.context import current_context
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.orm.execution.enqueue import enqueue_job
from mp_crm.orm.execution.tables import jobs
from mp_crm.records.storage import SYSTEM_METADATA

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

    from mp_crm.calculations.catalogue import CalculationCatalogue


pending_calculations = Table(
    "mp_calculation_pending",
    SYSTEM_METADATA,
    Column("job_id", Uuid[UUID], ForeignKey(jobs.c.id), primary_key=True),
    Column(
        "object_id",
        Uuid[UUID],
        ForeignKey("mp_registry_object.id", ondelete="CASCADE"),
        nullable=False,
    ),
    Column(
        "field_id",
        Uuid[UUID],
        ForeignKey("mp_registry_field.id", ondelete="CASCADE"),
        nullable=False,
    ),
)


def rebuild_payload(
    catalogue: CalculationCatalogue, object_key: str, field_key: str, *, force: bool
) -> dict[str, object]:
    revision = hashlib.sha256(
        "\n".join(
            item.snapshot
            for item in sorted(catalogue.objects.values(), key=lambda item: item.key)
        ).encode()
    ).hexdigest()
    return {
        "objectKey": object_key,
        "fieldKey": field_key,
        "revision": revision,
        "cursor": None,
        "processed": 0,
        "force": force,
    }


async def mark_pending(
    executor: AsyncSession | AsyncConnection,
    catalogue: CalculationCatalogue,
    object_key: str,
    field_key: str,
    job_id: UUID,
) -> None:
    await executor.execute(
        insert(pending_calculations)
        .values(
            job_id=job_id,
            object_id=catalogue.objects[object_key].id,
            field_id=catalogue.field(object_key, field_key).id,
        )
        .on_conflict_do_nothing()
    )


async def defer_fields(
    executor: AsyncSession | AsyncConnection,
    catalogue: CalculationCatalogue,
    fields: frozenset[tuple[str, str]],
) -> None:
    if not fields:
        return
    context = current_context()
    if context.effective_user_id is None:
        message = "A deferred calculation requires an authenticated execution owner"
        raise CalculationLimitError(message)
    for object_key, field_key in sorted(fields):
        request = JobRequest(
            HandlerKey("calculations.rebuild", 1),
            rebuild_payload(catalogue, object_key, field_key, force=False),
            context,
        )
        field_id = catalogue.field(object_key, field_key).id
        lock = int.from_bytes(
            hashlib.sha256(f"calculation.pending:{field_id}".encode()).digest()[:8],
            signed=True,
        )
        await executor.execute(select(func.pg_advisory_xact_lock(lock)))
        fingerprint = hashlib.sha256(request.fingerprint_source().encode()).hexdigest()
        # Hold the unstarted job row until the source transaction commits: a
        # claimant must not scan before the change coalesced into its request.
        # epoch stays positive across checkpoints, unlike attempts, so a partial
        # scan always receives a separate dirty follow-up starting at the root.
        pending = await executor.scalar(
            select(jobs.c.id)
            .join(pending_calculations, pending_calculations.c.job_id == jobs.c.id)
            .where(
                pending_calculations.c.field_id == field_id,
                jobs.c.request_hash == fingerprint,
                jobs.c.status == "queued",
                jobs.c.epoch == 0,
            )
            .order_by(jobs.c.created_at, jobs.c.id)
            .limit(1)
            .with_for_update(of=jobs)
        )
        if pending is not None:
            continue
        result = await enqueue_job(
            executor,
            request,
        )
        await mark_pending(executor, catalogue, object_key, field_key, result.job.id)
