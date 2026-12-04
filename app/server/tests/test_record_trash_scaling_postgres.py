"""Retention must make progress for supported large relation collections."""

from __future__ import annotations

from datetime import timedelta
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.json_codec import canonical_json, json_object
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.orm.execution.tables import audit, events, jobs
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import LEASE, WorkerHost
from mp_crm.workers.record_trash_cleanup import RecordTrashCleanupWorker
from mp_crm.workers.record_trash_purge import TRASH_PURGE_HANDLER
from tests.execution_support import setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import (
    OLD_ARCHIVE_DATE,
    drain_trash,
    set_trash_date,
)
from tests.test_relation_collection_scaling_postgres import ANCHOR, FIELDS, TARGET, seed
from tests.test_workflow_authority_postgres import (
    author_rules,
    capability_author,
    draft,
    publish,
)

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
UNLINK_COUNT = 1001


def test_expired_thousand_link_record_is_purged_without_losing_events() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 1000, owner=admin.id)
        record_id = fixture.anchors[0]
        await (await harness.container.get(RecordWriter)).delete(
            ANCHOR, record_id, 1, actor_id=admin.id
        )
        await set_trash_date(harness, record_id, OLD_ARCHIVE_DATE)
        worker = await harness.container.get(RecordTrashCleanupWorker)
        await worker.once()
        await drain_trash(harness.container)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(identity_table.c.id).where(identity_table.c.id == record_id)
                )
                is None
            )
            for table in (audit, events):
                assert (
                    await connection.scalar(
                        select(func.count())
                        .select_from(table)
                        .where(
                            table.c.event_type == "relation.unlink",
                            table.c.record_id == record_id,
                        )
                    )
                    == UNLINK_COUNT
                )
                assert (
                    await connection.scalar(
                        select(func.count())
                        .select_from(table)
                        .where(
                            table.c.event_type == "record.purge",
                            table.c.record_id == record_id,
                        )
                    )
                    == 1
                )

    run_identity_scenario(scenario)


FANOUT = 11
LARGE_LINKS = 1100
REDUCED_BATCH = 50
PRIVATE_PROOF_BYTES = 2000


def assert_private_proof(encoded: str) -> None:
    payload = json_object(encoded)
    proof = payload["deletedVisibility"]
    assert is_object_array(proof)
    assert len(proof) == 1
    event = payload["event"]
    assert is_string_object(event)
    assert {"deletedVisibility", "values"}.isdisjoint(event)
    assert len(canonical_json(payload).encode()) < PRIVATE_PROOF_BYTES


def test_large_retention_recovers_budget_and_projects_private_proof() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        author, role = await capability_author(harness, admin.id)
        fixture = await seed(harness, 1, 1, LARGE_LINKS, owner=author.id)
        await (await harness.container.get(VirtualIdentities)).ensure_system()
        uow = await harness.container.get(IUnitOfWork)
        policies = await harness.container.get(IAccessRepository)
        await (await harness.container.get(RolePolicies)).replace(
            admin.id,
            role,
            await uow.execute(policies.revision),
            (
                *author_rules(),
                Permission(ANCHOR, "read", "own"),
                Permission(TARGET, "read", "all"),
            ),
        )
        for _ in range(FANOUT):
            source = draft("unrelate", author.id)
            source["trigger"] = {
                "kind": "unrelate",
                "object_key": ANCHOR,
                "config": {"event": {"relation_key": FIELDS[0]}},
            }
            await publish(harness, author.id, source)
        source = draft("purge", author.id)
        source["trigger"] = {"kind": "purge", "object_key": ANCHOR}
        await publish(harness, author.id, source)
        record_id = fixture.anchors[0]
        await (await harness.container.get(RecordWriter)).delete(
            ANCHOR, record_id, 1, actor_id=admin.id
        )
        await set_trash_date(harness, record_id, OLD_ARCHIVE_DATE)
        await (await harness.container.get(RecordTrashCleanupWorker)).once()
        repository = await harness.container.get(IJobRepository)
        claim = await uow.execute(
            lambda: repository.claim((TRASH_PURGE_HANDLER,), uuid4(), LEASE)
        )
        assert claim is not None
        assert (
            await (await harness.container.get(WorkerHost)).execute_claim(claim)
        ).status == "queued"
        # More than 1000 selected deliveries fails at flush, after tentative edge
        # removal/audit inserts; recovery may only commit the smaller job payload.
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
        reduced = await uow.execute(lambda: repository.get(claim.job.id))
        assert json_object(reduced.payload_json)["batchLimit"] == REDUCED_BATCH
        attempts = await uow.execute(lambda: repository.attempts(claim.job.id))
        assert attempts[0]["outcome"] == "budget_reduced"
        assert attempts[0]["failureCode"] == "journal_limit"
        restarted = create_container(harness.settings)
        try:
            # A restarted worker can observe an idle poll while the durable
            # continuation is still queued for a later database timestamp.
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    update(jobs)
                    .where(jobs.c.id == claim.job.id)
                    .values(run_at=func.clock_timestamp() + timedelta(seconds=1))
                )
            await drain_trash(restarted)
        finally:
            await restarted.close()
        finished = await uow.execute(lambda: repository.get(claim.job.id))
        assert finished.status == "succeeded"
        assert finished.processed == LARGE_LINKS + 2
        async with harness.database.engine.connect() as connection:
            queued = tuple(
                (
                    await connection.execute(
                        select(jobs.c.payload_json).where(
                            jobs.c.handler == "workflow.event"
                        )
                    )
                ).scalars()
            )
            assert len(queued) == LARGE_LINKS * FANOUT + 1
            for encoded in queued:
                assert_private_proof(encoded)
            assert (
                await connection.scalar(
                    select(identity_table.c.id).where(identity_table.c.id == record_id)
                )
                is None
            )

    run_identity_scenario(scenario, timeout=180)
