"""One enqueue implementation for application and schema-transaction event fanout."""

from __future__ import annotations

import hashlib
from datetime import UTC
from typing import TYPE_CHECKING, cast
from uuid import uuid4

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert

from mp_crm.core.execution.errors import (
    ExecutionConflictError,
    ExecutionValidationError,
)
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.execution.models import EnqueueResult
from mp_crm.orm.execution.row_mapping import job_from_row
from mp_crm.orm.execution.tables import jobs

if TYPE_CHECKING:
    from datetime import datetime

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

    from mp_crm.core.execution.models import JobRequest


MAX_ENQUEUE_REQUESTS = 1000


async def enqueue_job(
    executor: AsyncConnection | AsyncSession, request: JobRequest
) -> EnqueueResult:
    return (await enqueue_jobs(executor, (request,)))[0]


async def enqueue_jobs(
    executor: AsyncConnection | AsyncSession, requests: tuple[JobRequest, ...]
) -> tuple[EnqueueResult, ...]:
    """Bounded atomic fanout; duplicate keys retain sequential enqueue semantics."""
    if not requests:
        return ()
    if len(requests) > MAX_ENQUEUE_REQUESTS:
        raise ExecutionValidationError
    prepared: dict[str, dict[str, object]] = {}
    keys: list[str] = []
    now = cast("datetime", await executor.scalar(select(func.clock_timestamp())))
    for request in requests:
        request.validate()
        fingerprint = hashlib.sha256(
            request.fingerprint_source().encode("utf-8")
        ).hexdigest()
        job_id = uuid4()
        key = (
            f"{request.namespace}:{request.context.effective_user_id}:{request.idempotency_key}"
            if request.idempotency_key is not None
            else f"unique:{job_id}"
        )
        keys.append(key)
        if key in prepared:
            if prepared[key]["request_hash"] != fingerprint:
                raise ExecutionConflictError
            continue
        prepared[key] = {
            "id": job_id,
            "handler": request.handler.name,
            "handler_version": request.handler.version,
            "payload_json": canonical_json(request.payload),
            "context_json": request.context.encoded(),
            "dedupe_key": key,
            "request_hash": fingerprint,
            "status": "queued",
            "version": 1,
            "attempts": 0,
            "max_attempts": request.max_attempts,
            "timeout_seconds": request.timeout_seconds,
            "run_at": request.run_at.astimezone(UTC) if request.run_at else now,
            "created_at": now,
            "epoch": 0,
            "recipient_key": request.recipient_key,
        }
    # Stable key order prevents competing overlapping batches taking unique-key
    # conflicts in opposite orders. Output order still follows the caller.
    statement = (
        insert(jobs)
        .values([prepared[key] for key in sorted(prepared)])
        .on_conflict_do_nothing(index_elements=[jobs.c.dedupe_key])
        .returning(jobs)
    )
    rows = {
        row["dedupe_key"]: row for row in (await executor.execute(statement)).mappings()
    }
    created = set(rows)
    missing = prepared.keys() - rows.keys()
    if missing:
        existing = (
            await executor.execute(select(jobs).where(jobs.c.dedupe_key.in_(missing)))
        ).mappings()
        for row in existing:
            if row["request_hash"] != prepared[row["dedupe_key"]]["request_hash"]:
                raise ExecutionConflictError
            rows[row["dedupe_key"]] = row
    result: list[EnqueueResult] = []
    for key in keys:
        result.append(EnqueueResult(job_from_row(rows[key]), key in created))
        created.discard(key)
    return tuple(result)
