"""Serialize retry admission with retirement of a job and its owning run."""

from uuid import UUID

from sqlalchemy import exists, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.execution.errors import (
    ExecutionHistoryExpiredError,
    ExecutionNotFoundError,
)
from mp_crm.core.execution.json_codec import json_object
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.workflows.tables import runs, steps


async def lock_retry_history(session: AsyncSession, job_id: UUID) -> None:
    stored = (
        await session.execute(
            select(jobs.c.handler, jobs.c.payload_json, jobs.c.history_purged_at).where(
                jobs.c.id == job_id
            )
        )
    ).one_or_none()
    if stored is None:
        raise ExecutionNotFoundError
    if stored.history_purged_at is not None:
        raise ExecutionHistoryExpiredError
    # The bounded step-history drain may already have removed the old step FK.
    # The retained delivery payload still identifies its immutable parent until
    # this job itself is retired. Decode only after checking its expiry marker.
    run_id: UUID | None = None
    if stored.handler in {"workflow.step", "workflow.http"}:
        value = json_object(stored.payload_json).get("runId")
        if isinstance(value, str):
            try:
                run_id = UUID(value)
            except ValueError:
                run_id = None
    # Same order as workflow control/retirement: parent first, then delivery.
    parents = (
        await session.execute(
            select(runs.c.history_purged_at)
            .where(
                or_(
                    runs.c.id == run_id,
                    runs.c.job_id == job_id,
                    exists(
                        select(1).where(
                            steps.c.run_id == runs.c.id, steps.c.job_id == job_id
                        )
                    ),
                )
            )
            .with_for_update()
        )
    ).all()
    if any(row[0] is not None for row in parents):
        raise ExecutionHistoryExpiredError
    row = (
        await session.execute(
            select(jobs.c.history_purged_at)
            .where(jobs.c.id == job_id)
            .with_for_update()
        )
    ).one_or_none()
    if row is None:
        raise ExecutionNotFoundError
    if row[0] is not None:
        raise ExecutionHistoryExpiredError
