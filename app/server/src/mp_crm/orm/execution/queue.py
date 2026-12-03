"""PostgreSQL queue with committed claims, bounded attempts and epoch/token fencing."""

from collections.abc import Callable
from datetime import datetime, timedelta
from typing import cast
from uuid import UUID, uuid4

from sqlalchemy import and_, func, or_, select, tuple_, update
from sqlalchemy import cast as sql_cast
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.sql.elements import ColumnElement

from mp_crm.core.contracts.value_shapes import is_uuid
from mp_crm.core.execution.errors import (
    ExecutionConflictError,
    ExecutionHistoryExpiredError,
    ExecutionNotFoundError,
    ExecutionValidationError,
    LostLeaseError,
)
from mp_crm.core.execution.json_codec import canonical_json
from mp_crm.core.execution.models import (
    EnqueueResult,
    HandlerKey,
    JobBatchResult,
    JobClaim,
    JobDiagnostics,
    JobRecord,
    JobRequest,
)
from mp_crm.orm.execution.diagnostics import read_diagnostics
from mp_crm.orm.execution.enqueue import enqueue_job, enqueue_jobs
from mp_crm.orm.execution.history_access import lock_retry_history
from mp_crm.orm.execution.routing import claim_recipient
from mp_crm.orm.execution.row_mapping import job_from_row as _job
from mp_crm.orm.execution.tables import attempts, jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork

MAX_PAGE_SIZE = 100
MAX_FAILURE_MESSAGE = 4000


_FAILURE_CODES = frozenset(
    {
        "handler_failed",
        "retryable_error",
        "access_denied",
        "version_conflict",
        "timeout",
        "invalid_payload",
        "validation_failed",
        "lease_expired",
    }
)
MAX_RECOVERIES = 16


class JobRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def _now(self) -> datetime:
        value = await self._uow.session.scalar(select(func.clock_timestamp()))
        return cast("datetime", value)

    async def diagnostics(self, supported: tuple[HandlerKey, ...]) -> JobDiagnostics:
        return await read_diagnostics(self._uow.session, supported)

    async def enqueue(self, request: JobRequest) -> EnqueueResult:
        return await enqueue_job(self._uow.session, request)

    async def enqueue_many(
        self, requests: tuple[JobRequest, ...]
    ) -> tuple[EnqueueResult, ...]:
        return await enqueue_jobs(self._uow.session, requests)

    async def claim(  # noqa: PLR0913 - lease, ownership, fairness and optional exact job
        self,
        handlers: tuple[HandlerKey, ...],
        worker_id: UUID,
        lease: timedelta,
        *,
        recover: Callable[[JobRecord, str], JobRequest | None] | None = None,
        fair: bool = False,
        job_id: UUID | None = None,
    ) -> JobClaim | None:
        if not handlers:
            return None
        if not is_uuid(worker_id) or not timedelta(seconds=25) <= lease <= timedelta(
            seconds=120
        ):
            raise ExecutionValidationError
        for key in handlers:
            key.validate()
        recipient = await claim_recipient(self._uow.session, fair=fair)
        for _ in range(MAX_RECOVERIES):
            # Statement time is a fresh database clock after admission/fence
            # waits and is stable enough to remain an indexable due bound.
            clock = func.statement_timestamp()
            eligible = or_(
                and_(jobs.c.status == "queued", jobs.c.run_at <= clock),
                and_(jobs.c.status == "running", jobs.c.leased_until <= clock),
            )
            statement = (
                select(jobs, clock.label("claim_now"))
                .where(
                    eligible,
                    recipient,
                    jobs.c.history_purged_at.is_(None),
                    tuple_(jobs.c.handler, jobs.c.handler_version).in_(
                        [(key.name, key.version) for key in handlers]
                    ),
                )
                .order_by(jobs.c.run_at, jobs.c.created_at, jobs.c.id)
                .limit(1)
                .with_for_update(skip_locked=True)
            )
            if job_id is not None:
                statement = statement.where(jobs.c.id == job_id)
            row = (await self._uow.session.execute(statement)).mappings().one_or_none()
            if row is None:
                return None
            now = cast("datetime", row["claim_now"])
            current = _job(row)
            epoch = int(row["epoch"])
            if current.status == "running":
                await self._end_attempt(
                    current.id, epoch, now, "lease_expired", "lease_expired"
                )
                if current.attempts >= current.max_attempts:
                    await self._uow.session.execute(
                        update(jobs)
                        .where(jobs.c.id == current.id)
                        .values(
                            status="failed",
                            failure_code="lease_expired",
                            finished_at=now,
                            version=jobs.c.version + 1,
                            lease_token=None,
                            worker_id=None,
                            leased_until=None,
                        )
                    )
                    continuation = (
                        None if recover is None else recover(current, "lease_expired")
                    )
                    if continuation is not None:
                        await self.enqueue(continuation)
                    continue
            epoch += 1
            lease_token = uuid4()
            deadline = now + lease
            updated = (
                (
                    await self._uow.session.execute(
                        update(jobs)
                        .where(jobs.c.id == current.id)
                        .values(
                            status="running",
                            version=jobs.c.version + 1,
                            attempts=jobs.c.attempts + 1,
                            epoch=epoch,
                            worker_id=worker_id,
                            lease_token=lease_token,
                            leased_until=deadline,
                            failure_code=None,
                            finished_at=None,
                        )
                        .returning(jobs)
                    )
                )
                .mappings()
                .one()
            )
            await self._uow.session.execute(
                attempts.insert().values(
                    job_id=current.id,
                    epoch=epoch,
                    worker_id=worker_id,
                    started_at=now,
                    outcome="running",
                )
            )
            return JobClaim(_job(updated), epoch, lease_token, deadline)
        return None

    def _fence(self, claim: JobClaim) -> tuple[ColumnElement[bool], ...]:
        return (
            jobs.c.id == claim.job.id,
            jobs.c.status == "running",
            jobs.c.epoch == claim.epoch,
            jobs.c.lease_token == claim.lease_token,
            jobs.c.leased_until > func.clock_timestamp(),
        )

    async def lock_claim(self, claim: JobClaim) -> JobRecord:
        row = (
            (
                await self._uow.session.execute(
                    select(jobs).where(*self._fence(claim)).with_for_update()
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise LostLeaseError
        return _job(row)

    async def _end_attempt(  # noqa: PLR0913 - Attempt identity, completion and safe diagnostic.
        self,
        job_id: UUID,
        epoch: int,
        now: datetime,
        outcome: str,
        code: str | None = None,
        *,
        message: str | None = None,
    ) -> None:
        await self._uow.session.execute(
            update(attempts)
            .where(
                attempts.c.job_id == job_id,
                attempts.c.epoch == epoch,
                attempts.c.ended_at.is_(None),
            )
            .values(
                ended_at=now,
                outcome=outcome,
                failure_code=code,
                failure_message=message,
            )
        )

    async def complete(self, claim: JobClaim) -> None:
        now = await self._now()
        found = await self._uow.session.scalar(
            update(jobs)
            .where(*self._fence(claim))
            .values(
                status="succeeded",
                version=jobs.c.version + 1,
                finished_at=now,
                failure_code=None,
                lease_token=None,
                worker_id=None,
                leased_until=None,
            )
            .returning(jobs.c.id)
        )
        if found is None:
            raise LostLeaseError
        await self._end_attempt(claim.job.id, claim.epoch, now, "succeeded")

    async def checkpoint(
        self,
        claim: JobClaim,
        result: JobBatchResult,
        *,
        budget_reason: str | None = None,
    ) -> None:
        if result.processed < 0 or (
            result.total is not None and result.processed > result.total
        ):
            raise ExecutionValidationError
        now = await self._now()
        found = await self._uow.session.scalar(
            update(jobs)
            .where(*self._fence(claim))
            .values(
                payload_json=canonical_json(result.payload),
                processed=result.processed,
                total=result.total,
                status="succeeded" if result.done else "queued",
                version=jobs.c.version + 1,
                attempts=jobs.c.attempts if result.done else 0,
                run_at=now,
                finished_at=now if result.done else None,
                failure_code=None,
                lease_token=None,
                worker_id=None,
                leased_until=None,
            )
            .returning(jobs.c.id)
        )
        if found is None:
            raise LostLeaseError
        await self._end_attempt(
            claim.job.id,
            claim.epoch,
            now,
            "budget_reduced"
            if budget_reason is not None
            else "succeeded"
            if result.done
            else "checkpoint",
            "journal_limit" if budget_reason is not None else None,
            message=budget_reason,
        )

    async def retry(self, job_id: UUID, expected_version: int) -> JobRecord:
        await lock_retry_history(self._uow.session, job_id)
        row = (
            (
                await self._uow.session.execute(
                    update(jobs)
                    .where(
                        jobs.c.id == job_id,
                        jobs.c.version == expected_version,
                        jobs.c.status.in_(("failed", "cancelled")),
                        jobs.c.history_purged_at.is_(None),
                    )
                    .values(
                        status="queued",
                        attempts=0,
                        version=jobs.c.version + 1,
                        failure_code=None,
                        finished_at=None,
                        run_at=func.clock_timestamp(),
                    )
                    .returning(jobs)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise ExecutionConflictError
        return _job(row)

    async def fail(
        self, claim: JobClaim, *, retryable: bool, code: str, message: str | None = None
    ) -> str:
        if code not in _FAILURE_CODES or (
            message is not None and not 1 <= len(message) <= MAX_FAILURE_MESSAGE
        ):
            raise ExecutionValidationError
        current = await self.lock_claim(claim)
        now = await self._now()
        retry = retryable and current.attempts < current.max_attempts
        delay_seconds = min(300, 3 * 2 ** (current.attempts - 1))
        status = "queued" if retry else "failed"
        found = await self._uow.session.scalar(
            update(jobs)
            .where(*self._fence(claim))
            .values(
                status=status,
                version=jobs.c.version + 1,
                failure_code=code,
                finished_at=None if retry else now,
                run_at=now + timedelta(seconds=delay_seconds)
                if retry
                else current.run_at,
                lease_token=None,
                worker_id=None,
                leased_until=None,
            )
            .returning(jobs.c.id)
        )
        if found is None:
            raise LostLeaseError
        await self._end_attempt(
            current.id,
            claim.epoch,
            now,
            "retry" if retry else "failed",
            code,
            message=message,
        )
        return status

    async def get(self, job_id: UUID) -> JobRecord:
        row = (
            (await self._uow.session.execute(select(jobs).where(jobs.c.id == job_id)))
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise ExecutionNotFoundError
        if row["history_purged_at"] is not None:
            raise ExecutionHistoryExpiredError
        return _job(row)

    async def list(self, limit: int, offset: int) -> tuple[dict[str, object], ...]:
        if (
            type(limit) is not int
            or not 1 <= limit <= MAX_PAGE_SIZE
            or type(offset) is not int
            or offset < 0
        ):
            raise ExecutionValidationError
        context = sql_cast(jobs.c.context_json, JSONB)
        rows = (
            await self._uow.session.execute(
                select(
                    jobs.c.id,
                    jobs.c.handler,
                    jobs.c.handler_version,
                    jobs.c.status,
                    jobs.c.version,
                    jobs.c.attempts,
                    jobs.c.max_attempts,
                    jobs.c.run_at,
                    jobs.c.created_at,
                    jobs.c.finished_at,
                    jobs.c.failure_code,
                    jobs.c.processed,
                    jobs.c.total,
                    context["effectiveUserId"].astext.label("effective_user_id"),
                    context["correlationId"].astext.label("correlation_id"),
                )
                .where(jobs.c.history_purged_at.is_(None))
                .order_by(jobs.c.created_at, jobs.c.id)
                .limit(limit)
                .offset(offset)
            )
        ).mappings()
        return tuple(
            {
                "id": str(row["id"]),
                "handler": row["handler"],
                "handlerVersion": row["handler_version"],
                "status": row["status"],
                "version": row["version"],
                "attempts": row["attempts"],
                "maxAttempts": row["max_attempts"],
                "runAt": row["run_at"].isoformat(),
                "createdAt": row["created_at"].isoformat(),
                "finishedAt": row["finished_at"].isoformat()
                if row["finished_at"]
                else None,
                "failureCode": row["failure_code"],
                "effectiveUserId": row["effective_user_id"],
                "correlationId": row["correlation_id"],
                "progress": {"processed": row["processed"], "total": row["total"]},
            }
            for row in rows
        )

    async def attempts(self, job_id: UUID) -> tuple[dict[str, object], ...]:
        await self.get(job_id)
        rows = (
            await self._uow.session.execute(
                select(attempts)
                .where(attempts.c.job_id == job_id)
                .order_by(attempts.c.epoch)
            )
        ).mappings()
        return tuple(
            {
                "epoch": row["epoch"],
                "workerId": str(row["worker_id"]),
                "startedAt": row["started_at"].isoformat(),
                "endedAt": row["ended_at"].isoformat() if row["ended_at"] else None,
                "outcome": row["outcome"],
                "failureCode": row["failure_code"],
                "failureMessage": row["failure_message"],
            }
            for row in rows
        )

    async def cancel(self, job_id: UUID, expected_version: int) -> JobRecord:
        row = (
            (
                await self._uow.session.execute(
                    select(jobs).where(jobs.c.id == job_id).with_for_update()
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            raise ExecutionNotFoundError
        if row["history_purged_at"] is not None:
            raise ExecutionHistoryExpiredError
        current = _job(row)
        if type(expected_version) is not int or current.version != expected_version:
            raise ExecutionConflictError
        if current.status == "cancelled":
            return current
        if current.status in {"succeeded", "failed"}:
            raise ExecutionConflictError
        now = await self._now()
        if current.status == "running":
            await self._end_attempt(current.id, int(row["epoch"]), now, "cancelled")
        await self._uow.session.execute(
            update(jobs)
            .where(jobs.c.id == job_id)
            .values(
                status="cancelled",
                version=jobs.c.version + 1,
                finished_at=now,
                failure_code=None,
                lease_token=None,
                worker_id=None,
                leased_until=None,
            )
        )
        return await self.get(job_id)
