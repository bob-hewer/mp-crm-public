"""Explicit operator snapshots; queue contents and credentials never leave storage."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

from sqlalchemy import and_, func, select, tuple_

from mp_crm.core.execution.models import HandlerKey, JobDiagnostics
from mp_crm.orm.execution.tables import jobs

if TYPE_CHECKING:
    from datetime import datetime

    from sqlalchemy.ext.asyncio import AsyncSession

MAX_INCOMPATIBLE_SIGNATURES = 50


async def read_diagnostics(
    session: AsyncSession, supported: tuple[HandlerKey, ...]
) -> JobDiagnostics:
    clock = func.statement_timestamp()
    queued, running, failed = (
        jobs.c.status == status for status in ("queued", "running", "failed")
    )
    active = jobs.c.status.in_(("queued", "running"))
    incompatible = and_(
        active,
        tuple_(jobs.c.handler, jobs.c.handler_version).not_in(
            tuple((key.name, key.version) for key in supported)
        ),
    )
    row = (
        (
            await session.execute(
                select(
                    clock.label("observed_at"),
                    func.count().filter(queued).label("queued"),
                    func.count().filter(running).label("running"),
                    func.count().filter(failed).label("failed"),
                    func.count()
                    .filter(and_(running, jobs.c.leased_until <= clock))
                    .label("expired"),
                    func.min(jobs.c.run_at)
                    .filter(and_(queued, jobs.c.run_at <= clock))
                    .label("oldest_due"),
                    func.count().filter(incompatible).label("incompatible"),
                )
                .select_from(jobs)
                .where(
                    jobs.c.status.in_(("queued", "running", "failed")),
                    jobs.c.history_purged_at.is_(None),
                )
            )
        )
        .mappings()
        .one()
    )
    signatures = (
        await session.execute(
            select(
                jobs.c.handler, jobs.c.handler_version, func.count().label("jobs_count")
            )
            .where(incompatible)
            .group_by(jobs.c.handler, jobs.c.handler_version)
            .order_by(func.count().desc(), jobs.c.handler, jobs.c.handler_version)
            .limit(MAX_INCOMPATIBLE_SIGNATURES + 1)
        )
    ).all()
    return JobDiagnostics(
        observed_at=cast("datetime", row["observed_at"]),
        queued=cast("int", row["queued"]),
        running=cast("int", row["running"]),
        failed=cast("int", row["failed"]),
        expired_claims=cast("int", row["expired"]),
        oldest_due_at=cast("datetime | None", row["oldest_due"]),
        incompatible_jobs=cast("int", row["incompatible"]),
        incompatible=tuple(
            (HandlerKey(str(name), int(version)), int(count))
            for name, version, count in signatures[:MAX_INCOMPATIBLE_SIGNATURES]
        ),
        incompatible_truncated=len(signatures) > MAX_INCOMPATIBLE_SIGNATURES,
    )
