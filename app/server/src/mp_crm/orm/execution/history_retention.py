"""Bounded detailed-history retirement; existing rows retain replay barriers."""

from datetime import datetime, timedelta
from typing import cast as type_cast
from uuid import UUID

from sqlalchemy import (
    Text,
    Uuid,
    and_,
    case,
    cast,
    delete,
    exists,
    func,
    or_,
    select,
    update,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.sql.elements import ColumnElement

from mp_crm.orm.calculations.deferred import pending_calculations
from mp_crm.orm.execution.tables import attempts, jobs
from mp_crm.orm.record_retention import retention_job_key
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.tables import human_tasks, runs, steps
from mp_crm.orm.workflows.terminal import (
    TERMINAL_STATUSES,
    effective_finished_at,
    effective_status,
)
from mp_crm.records.lifecycle import TRASH_RETENTION
from mp_crm.records.storage import identity_table

RETENTION_DAYS = 90
PARENT_BATCH = 10
CHILD_BATCH = 250


def trash_recovery_pin() -> ColumnElement[bool]:
    # Safe point lookup; timestamps/key formatting remain owned by discovery.
    raw_id = cast(jobs.c.payload_json, JSONB)["recordId"].astext
    record_id = case(
        (func.pg_input_is_valid(raw_id, "uuid"), cast(raw_id, Uuid(as_uuid=True))),
        else_=None,
    )
    return and_(
        jobs.c.handler == "records.trash_purge",
        jobs.c.status.in_(("failed", "cancelled")),
        exists(
            select(1).where(
                identity_table.c.id == record_id,
                identity_table.c.deleted_at
                <= func.statement_timestamp() - TRASH_RETENTION,
                jobs.c.dedupe_key
                == retention_job_key(identity_table.c.id, identity_table.c.deleted_at),
            )
        ),
    )


class ExecutionHistoryRetention:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def purge_expired(self) -> int:
        """One UoW, at most ten parents and 250 children; no process cursor."""
        now = type_cast(
            "datetime", await self._uow.session.scalar(select(func.clock_timestamp()))
        )
        cutoff = now - timedelta(days=RETENTION_DAYS)
        child_budget = CHILD_BATCH
        changed = 0
        active_job = jobs.alias("retention_active_job")
        active_payload = cast(active_job.c.payload_json, JSONB)
        pinned = or_(
            exists(
                select(1).where(
                    human_tasks.c.run_id == runs.c.id, human_tasks.c.status == "pending"
                )
            ),
            exists(
                select(1)
                .select_from(steps.join(active_job, active_job.c.id == steps.c.job_id))
                .where(
                    steps.c.run_id == runs.c.id,
                    active_job.c.status.in_(("queued", "running")),
                )
            ),
            exists(
                select(1).where(
                    active_job.c.status.in_(("queued", "running")),
                    or_(
                        active_job.c.id == runs.c.job_id,
                        and_(
                            active_job.c.handler.in_(
                                ("workflow.step", "workflow.http")
                            ),
                            active_payload["runId"].astext == cast(runs.c.id, Text),
                        ),
                    ),
                )
            ),
        )
        pending_runs = (
            select(runs.c.id)
            .where(runs.c.history_cleanup_pending)
            .order_by(runs.c.history_purged_at, runs.c.id)
            .limit(PARENT_BATCH)
        )
        terminal_runs = (
            select(runs.c.id)
            .where(
                runs.c.history_purged_at.is_(None),
                runs.c.status.in_(TERMINAL_STATUSES),
                runs.c.finished_at <= cutoff,
                ~pinned,
            )
            .order_by(runs.c.finished_at, runs.c.id)
            .limit(PARENT_BATCH)
        )
        projected_runs = (
            select(runs.c.id)
            .join(jobs, jobs.c.id == runs.c.job_id)
            .where(
                runs.c.history_purged_at.is_(None),
                runs.c.status == "running",
                jobs.c.history_purged_at.is_(None),
                jobs.c.status.in_(TERMINAL_STATUSES),
                effective_finished_at() <= cutoff,
                ~pinned,
            )
            .order_by(jobs.c.finished_at, runs.c.id)
            .limit(PARENT_BATCH)
        )
        candidates = pending_runs.union_all(terminal_runs, projected_runs)
        statement = (
            select(
                runs.c.id,
                runs.c.history_purged_at,
                effective_status().label("terminal_status"),
                effective_finished_at().label("terminal_at"),
            )
            .outerjoin(jobs, jobs.c.id == runs.c.job_id)
            .where(
                runs.c.id.in_(candidates),
                ~pinned,
                effective_status().in_(TERMINAL_STATUSES),
                effective_finished_at() <= cutoff,
                or_(runs.c.history_purged_at.is_(None), runs.c.history_cleanup_pending),
            )
            .order_by(
                runs.c.history_purged_at.asc().nulls_last(),
                effective_finished_at(),
                runs.c.id,
            )
            .limit(PARENT_BATCH)
            .with_for_update(of=runs, skip_locked=True)
        )
        rows = (await self._uow.session.execute(statement)).mappings().all()
        for selected in rows:
            # A retry may commit between the initial statement snapshot and
            # acquisition of the parent lock without updating the parent tuple.
            # Re-read current delivery/pins in a fresh statement under this lock.
            row = (
                (
                    await self._uow.session.execute(
                        select(
                            runs.c.id,
                            runs.c.history_purged_at,
                            effective_status().label("terminal_status"),
                            effective_finished_at().label("terminal_at"),
                        )
                        .outerjoin(jobs, jobs.c.id == runs.c.job_id)
                        .where(
                            runs.c.id == selected["id"],
                            ~pinned,
                            effective_status().in_(TERMINAL_STATUSES),
                            effective_finished_at() <= cutoff,
                            or_(
                                runs.c.history_purged_at.is_(None),
                                runs.c.history_cleanup_pending,
                            ),
                        )
                    )
                )
                .mappings()
                .one_or_none()
            )
            if row is None:
                continue
            if row["history_purged_at"] is None:
                await self._uow.session.execute(
                    update(runs)
                    .where(runs.c.id == row["id"])
                    .values(
                        history_purged_at=now,
                        history_cleanup_pending=True,
                        checkpoint_json="{}",
                        status=row["terminal_status"],
                        finished_at=row["terminal_at"],
                    )
                )
                changed += 1
            for table in (steps, human_tasks):
                if child_budget:
                    ids = (
                        select(table.c.id)
                        .where(table.c.run_id == row["id"])
                        .order_by(
                            table.c.revision if table is steps else table.c.run_revision
                        )
                        .limit(child_budget)
                    )
                    removed = (
                        await self._uow.session.execute(
                            delete(table)
                            .where(table.c.id.in_(ids))
                            .returning(table.c.id)
                        )
                    ).all()
                    child_budget -= len(removed)
                    changed += len(removed)
            await self._finish_run_cleanup(row["id"])
            if not child_budget:
                break

        # A completed step remains detailed until its parent run is retired.
        run_pin = exists(
            select(1).where(
                runs.c.history_purged_at.is_(None),
                or_(
                    runs.c.job_id == jobs.c.id,
                    exists(
                        select(1).where(
                            steps.c.run_id == runs.c.id, steps.c.job_id == jobs.c.id
                        )
                    ),
                ),
            )
        )
        calculation_pin = exists(
            select(1).where(pending_calculations.c.job_id == jobs.c.id)
        )
        fresh_jobs = (
            select(jobs.c.id)
            .where(
                jobs.c.history_purged_at.is_(None),
                jobs.c.status.in_(TERMINAL_STATUSES),
                jobs.c.finished_at <= cutoff,
                ~run_pin,
                ~calculation_pin,
                ~trash_recovery_pin(),
            )
            .order_by(jobs.c.finished_at, jobs.c.id)
            .limit(PARENT_BATCH)
        )
        pending_jobs = (
            select(jobs.c.id)
            .where(jobs.c.history_cleanup_pending)
            .order_by(jobs.c.finished_at, jobs.c.id)
            .limit(PARENT_BATCH)
        )
        candidates = (
            select(jobs.c.id)
            .where(
                jobs.c.id.in_(pending_jobs.union_all(fresh_jobs)),
                jobs.c.status.in_(TERMINAL_STATUSES),
                jobs.c.finished_at <= cutoff,
                or_(jobs.c.history_purged_at.is_(None), jobs.c.history_cleanup_pending),
                ~run_pin,
                ~calculation_pin,
                ~trash_recovery_pin(),
            )
            .order_by(jobs.c.finished_at, jobs.c.id)
            .limit(max(0, PARENT_BATCH - len(rows)))
            .with_for_update(skip_locked=True)
        )
        for job_id in (await self._uow.session.scalars(candidates)).all():
            if not child_budget:
                break
            # Mark first: retry cannot observe partial detailed history. The
            # marker and child existence are the durable cleanup cursor.
            await self._uow.session.execute(
                update(jobs)
                .where(jobs.c.id == job_id, jobs.c.history_purged_at.is_(None))
                .values(
                    history_purged_at=now,
                    history_cleanup_pending=True,
                    payload_json="{}",
                    processed=0,
                    total=None,
                )
            )
            changed += 1
            # Checkpointed jobs can have more attempts than max_attempts.
            removed = await self._delete_attempts(job_id, child_budget)
            child_budget -= removed
            changed += removed
            if not await self._uow.session.scalar(
                select(exists().where(attempts.c.job_id == job_id))
            ):
                await self._uow.session.execute(
                    update(jobs)
                    .where(jobs.c.id == job_id)
                    .values(history_cleanup_pending=False)
                )
        return changed

    async def _finish_run_cleanup(self, run_id: UUID) -> None:
        remaining = or_(
            exists(select(1).where(steps.c.run_id == run_id)),
            exists(select(1).where(human_tasks.c.run_id == run_id)),
        )
        if not await self._uow.session.scalar(select(remaining)):
            await self._uow.session.execute(
                update(runs)
                .where(runs.c.id == run_id)
                .values(history_cleanup_pending=False)
            )

    async def _delete_attempts(self, job_id: UUID, limit: int) -> int:
        epochs = (
            select(attempts.c.epoch)
            .where(attempts.c.job_id == job_id)
            .order_by(attempts.c.epoch)
            .limit(limit)
        )
        predicate: ColumnElement[bool] = and_(
            attempts.c.job_id == job_id, attempts.c.epoch.in_(epochs)
        )
        return len(
            (
                await self._uow.session.execute(
                    delete(attempts).where(predicate).returning(attempts.c.epoch)
                )
            ).all()
        )
