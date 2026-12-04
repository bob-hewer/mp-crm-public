"""Retention rollback, finite budget recovery and existing queue fencing."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.bootstrap.container import create_container
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.errors import JournalLimitError
from mp_crm.core.execution.i_event_deliveries import IEventDeliveries
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.orm.execution.tables import audit, jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.lifecycle import TRASH_EDGE_BATCH
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import LEASE, WorkerHost
from mp_crm.workers.record_trash_cleanup import RecordTrashCleanupWorker
from mp_crm.workers.record_trash_purge import TRASH_PURGE_HANDLER
from tests.execution_support import (
    ALREADY_DUE,
    backdate_immediate_jobs,
    next_job,
    pending_jobs,
)
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import OLD_ARCHIVE_DATE, set_trash_date
from tests.test_relation_collection_scaling_postgres import ANCHOR, seed
from tests.test_workflow_recovery_process_postgres import crash, restart, wait_due

if TYPE_CHECKING:
    from mp_crm.core.execution.changes import Change
    from mp_crm.core.execution.i_event_deliveries import EventDelivery
    from mp_crm.core.execution.models import JobClaim, JobRecord
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
MAX_REDUCTIONS = 7
RECOVERY_LOCK_CALL = 2
SMALL_UNLINKS = 3


async def prepare(harness: IdentityHarness, *, count: int = 1) -> tuple[UUID, ...]:
    admin = await harness.bootstrap()
    await (await harness.container.get(VirtualIdentities)).ensure_system()
    fixture = await seed(harness, count, 1, 2, owner=admin.id)
    writer = await harness.container.get(RecordWriter)
    for record_id in fixture.anchors:
        await writer.delete(ANCHOR, record_id, 1, actor_id=admin.id)
        await set_trash_date(harness, record_id, OLD_ARCHIVE_DATE)
    await (await harness.container.get(RecordTrashCleanupWorker)).once()
    return fixture.anchors


def test_budget_recovery_after_progress_preserves_unknown_total() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await prepare(harness)
        worker = await harness.container.get(WorkerHost)
        first = await next_job(worker.once)
        assert first.status == "queued"
        assert first.job_id is not None
        job_id = first.job_id
        repository = await harness.container.get(IJobRepository)
        uow = await harness.container.get(IUnitOfWork)
        current = await uow.execute(lambda: repository.get(job_id))
        assert current.processed == SMALL_UNLINKS
        assert current.total is None
        dynamic = await harness.container.get(IEventDeliveries)
        original = dynamic.resolve_many

        async def reject(
            entries: tuple[tuple[Change, dict[str, object]], ...],
        ) -> tuple[tuple[EventDelivery, ...], ...]:
            if any(change.event_type == "record.purge" for change, _ in entries):
                raise JournalLimitError
            return await original(entries)

        with patch.object(dynamic, "resolve_many", side_effect=reject):
            assert (await next_job(worker.once)).status == "queued"
        current = await uow.execute(lambda: repository.get(job_id))
        assert current.processed == SMALL_UNLINKS
        assert current.total is None
        assert json_object(current.payload_json)["batchLimit"] == TRASH_EDGE_BATCH // 2
        assert (await next_job(worker.once)).status == "succeeded"
        current = await uow.execute(lambda: repository.get(job_id))
        assert current.processed == SMALL_UNLINKS + 1
        assert current.total == current.processed

    run_identity_scenario(scenario)


@pytest.mark.parametrize("fence", ["cancel", "expired", "reclaimed"])
def test_budget_recovery_never_revives_lost_or_cancelled_claim(fence: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        (record_id,) = await prepare(harness)
        await backdate_immediate_jobs(harness.database, TRASH_PURGE_HANDLER)
        repository = await harness.container.get(IJobRepository)
        uow = await harness.container.get(IUnitOfWork)
        claim = await uow.execute(
            lambda: repository.claim((TRASH_PURGE_HANDLER,), uuid4(), LEASE)
        )
        assert claim is not None
        dynamic = await harness.container.get(IEventDeliveries)
        original_deliveries, original_lock = dynamic.resolve_many, repository.lock_claim
        lock_calls = 0
        other = create_container(harness.settings)

        async def reject(
            entries: tuple[tuple[Change, dict[str, object]], ...],
        ) -> tuple[tuple[EventDelivery, ...], ...]:
            if any(change.event_type == "relation.unlink" for change, _ in entries):
                raise JournalLimitError
            return await original_deliveries(entries)

        async def fence_recovery(selected: JobClaim) -> JobRecord:
            nonlocal lock_calls
            lock_calls += 1
            if lock_calls == RECOVERY_LOCK_CALL:
                if fence == "cancel":
                    remote = await other.get(IJobRepository)
                    transactions = await other.get(SqlAlchemyUnitOfWork)

                    async def cancel() -> None:
                        current = await remote.get(selected.job.id)
                        await remote.cancel(current.id, current.version)

                    await transactions.execute(cancel)
                else:
                    async with harness.database.engine.begin() as connection:
                        await connection.execute(
                            update(jobs)
                            .where(jobs.c.id == selected.job.id)
                            .values(leased_until=ALREADY_DUE)
                        )
                    if fence == "reclaimed":
                        remote = await other.get(IJobRepository)
                        transactions = await other.get(SqlAlchemyUnitOfWork)
                        replacement = await transactions.execute(
                            lambda: remote.claim((TRASH_PURGE_HANDLER,), uuid4(), LEASE)
                        )
                        assert replacement is not None
                        assert replacement.epoch > selected.epoch
            return await original_lock(selected)

        try:
            with (
                patch.object(dynamic, "resolve_many", side_effect=reject),
                patch.object(repository, "lock_claim", side_effect=fence_recovery),
            ):
                result = await (await harness.container.get(WorkerHost)).execute_claim(
                    claim
                )
            assert result.status == "lease_lost"
            current = await uow.execute(lambda: repository.get(claim.job.id))
            assert json_object(current.payload_json)["batchLimit"] == TRASH_EDGE_BATCH
            assert current.processed == 0
            async with harness.database.engine.connect() as connection:
                assert (
                    await connection.scalar(
                        select(func.count())
                        .select_from(audit)
                        .where(
                            audit.c.record_id == record_id,
                            audit.c.event_type == "relation.unlink",
                        )
                    )
                    == 0
                )
        finally:
            await other.close()

    run_identity_scenario(scenario)


def test_poison_record_is_visible_and_cannot_starve_other_retention_jobs() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        identities = await prepare(harness, count=2)
        bad = identities[0]
        dynamic = await harness.container.get(IEventDeliveries)
        original = dynamic.resolve_many

        async def reject(
            entries: tuple[tuple[Change, dict[str, object]], ...],
        ) -> tuple[tuple[EventDelivery, ...], ...]:
            if any(
                change.event_type == "relation.unlink" and change.record_id == bad
                for change, _ in entries
            ):
                raise JournalLimitError
            return await original(entries)

        worker = await harness.container.get(WorkerHost)
        with patch.object(dynamic, "resolve_many", side_effect=reject):
            outcomes: list[str] = []
            for _ in range(20):
                result = await next_job(
                    worker.once,
                    pending_work=lambda: pending_jobs(
                        harness.database, (TRASH_PURGE_HANDLER,)
                    ),
                )
                outcomes.append(result.status)
                if result.status == "idle":
                    break
        assert "failed" in outcomes
        assert "succeeded" in outcomes
        assert outcomes[-1] == "idle"
        async with harness.database.engine.connect() as connection:
            survivors = tuple(
                (
                    await connection.execute(
                        select(identity_table.c.id).where(
                            identity_table.c.id.in_(identities)
                        )
                    )
                ).scalars()
            )
            assert survivors == (bad,)
            failed_id = await connection.scalar(
                select(jobs.c.id).where(
                    jobs.c.handler == TRASH_PURGE_HANDLER.name,
                    jobs.c.status == "failed",
                )
            )
            assert isinstance(failed_id, UUID)
        repository = await harness.container.get(IJobRepository)
        uow = await harness.container.get(IUnitOfWork)
        attempts = await uow.execute(lambda: repository.attempts(failed_id))
        assert len(attempts) == MAX_REDUCTIONS
        assert [row["outcome"] for row in attempts[:-1]] == ["budget_reduced"] * (
            MAX_REDUCTIONS - 1
        )
        assert attempts[-1]["outcome"] == "failed"
        # A terminal poison job is durable and excluded by discovery's indexed
        # exact dedupe lookup; it cannot occupy a future candidate slot.
        await (await harness.container.get(RecordTrashCleanupWorker)).once()
        assert (await worker.once()).status == "idle"

    run_identity_scenario(scenario)


@pytest.mark.parametrize("point", ["before_retention_commit", "after_commit"])
def test_real_process_kill_retention_checkpoints_resume_twice(point: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        (record_id,) = await prepare(harness)
        config = harness.settings.file_storage_root / "trash-recovery.json"
        config.write_text(
            json.dumps(
                {
                    "env": "test",
                    "database_url": harness.settings.database_url.get_secret_value(),
                    "file_storage_root": str(harness.settings.file_storage_root),
                    "configuration_source_root": str(
                        harness.settings.configuration_source_root
                    ),
                }
            ),
            encoding="utf-8",
        )
        async with harness.database.engine.connect() as connection:
            job_id = await connection.scalar(
                select(jobs.c.id).where(jobs.c.handler == TRASH_PURGE_HANDLER.name)
            )
            assert isinstance(job_id, UUID)
        await crash(config, point)
        async with harness.database.engine.connect() as connection:
            count = await connection.scalar(
                select(func.count())
                .select_from(audit)
                .where(
                    audit.c.record_id == record_id,
                    audit.c.event_type == "relation.unlink",
                )
            )
            assert count == (0 if point == "before_retention_commit" else SMALL_UNLINKS)
            assert (
                await connection.scalar(
                    select(identity_table.c.id).where(identity_table.c.id == record_id)
                )
                == record_id
            )
        if point == "before_retention_commit":
            await wait_due(harness, job_id, lease=True)
        await restart(config)
        await restart(config)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(identity_table.c.id).where(identity_table.c.id == record_id)
                )
                is None
            )
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(audit)
                    .where(
                        audit.c.record_id == record_id,
                        audit.c.event_type == "relation.unlink",
                    )
                )
                == SMALL_UNLINKS
            )
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(audit)
                    .where(
                        audit.c.record_id == record_id,
                        audit.c.event_type == "record.purge",
                    )
                )
                == 1
            )

    run_identity_scenario(scenario, timeout=90)
