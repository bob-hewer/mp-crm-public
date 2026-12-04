"""A broad fan-out commits its source and recovers through bounded durable jobs."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.calculations.rebuild_actions import CalculationRebuildActions
from mp_crm.core.execution.context import actor_context
from mp_crm.orm.calculations.deferred import pending_calculations
from mp_crm.orm.execution.tables import (
    jobs,
)
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from mp_crm.workers.host import WorkerHost
from tests.execution_support import next_job
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def dirty_after_first_batch(
    harness: IdentityHarness, actor: UUID, source: RecordResult
) -> None:
    host = await harness.container.get(WorkerHost)
    assert (await next_job(host.once)).status == "queued"
    reader = await harness.container.get(RecordReader)
    writer = await harness.container.get(RecordWriter)
    current = await reader.get("CalcProject", source.id)
    with actor_context(actor):
        await writer.update(
            "CalcProject", source.id, current.version, {"name": "Latest"}
        )


async def finish_rebuild(
    harness: IdentityHarness, host: WorkerHost, max_batches: int
) -> None:
    for _ in range(max_batches):
        result = await next_job(host.once)
        assert result.status in {"queued", "succeeded"}
        if result.status == "succeeded":
            async with harness.database.engine.connect() as connection:
                states = (await connection.execute(select(jobs))).mappings().all()
                if all(row["status"] == "succeeded" for row in states):
                    break
    else:
        pytest.fail("Rebuild did not finish within its bounded batches")
    assert (await host.once()).status == "idle"


def test_completed_rebuild_clears_older_pending_but_preserves_newer_work() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        actions = await harness.container.get(CalculationRebuildActions)
        requests = [
            await actions.enqueue_calculation(
                admin.id,
                "CalcProject",
                "total",
                run_automations=False,
                idempotency_key=f"supersession-{index}",
            )
            for index in range(3)
        ]
        # Failure happens after all three requests have already been tracked.
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs)
                .where(jobs.c.id == requests[0].job.id)
                .values(status="failed")
            )
        host = await harness.container.get(WorkerHost)
        assert (await next_job(host.once)).status == "succeeded"
        async with harness.database.engine.connect() as connection:
            assert list(
                (
                    await connection.execute(select(pending_calculations.c.job_id))
                ).scalars()
            ) == [requests[2].job.id]
        assert (await next_job(host.once)).status == "succeeded"
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count()).select_from(pending_calculations)
                )
                == 0
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    ("fanout", "publication"), [(1101, False), (20000, False), (1101, True)]
)
def test_broad_lookup_fanout_is_pending_until_all_batches_commit(
    fanout: int, *, publication: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        project_fields = cast("dict[str, object]", documents[0]["fields"])
        for key in ("total", "paidTotal", "names", "count"):
            del project_fields[key]
        cast("dict[str, object]", documents[1]["fields"])["projectName"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "project.name"}},
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        source = await writer.create("CalcProject", {"name": "Old"})
        ids = [uuid4() for _ in range(fanout)]
        registry = await harness.container.get(Registry)
        now = datetime.now(UTC)
        async with harness.database.engine.begin() as connection:
            definition = await registry.get(connection, "CalcItem")
            table = record_table(definition)
            relation = RelationGraph(await registry.all(connection)).get(
                "CalcItem", "project"
            )
            await connection.execute(
                identity_table.insert(),
                [
                    {
                        "id": item,
                        "object_id": definition.id,
                        "version": 1,
                        "created_at": now,
                        "updated_at": now,
                    }
                    for item in ids
                ],
            )
            await connection.execute(
                table.insert(),
                [
                    {"record_id": item, "name": str(index), "projectName": "Old"}
                    for index, item in enumerate(ids)
                ],
            )
            await connection.execute(
                relation_table(relation).insert(),
                [{"source_id": item, "target_id": source.id} for item in ids],
            )
        with actor_context(admin.id):
            if publication:
                project_fields["alias"] = {"type": "short_text", "defaultValue": "New"}
                cast("dict[str, object]", documents[1]["fields"])["projectName"] = {
                    "type": "lookup",
                    "config": {"calculation": {"path": "project.alias"}},
                }
                await apply_test_definitions(harness, documents)
            else:
                updated = await writer.update(
                    "CalcProject", source.id, source.version, {"name": "New"}
                )
                assert updated.values["name"] == "New"
        assert (await reader.get("CalcItem", ids[0])).pending_calculations == (
            "projectName",
        )
        host = await harness.container.get(WorkerHost)
        dirty = fanout == 1101 and not publication  # noqa: PLR2004 - bounded fixture.
        if dirty:
            await dirty_after_first_batch(harness, admin.id, source)
        await finish_rebuild(harness, host, (fanout // 100 + 5) * (2 if dirty else 1))
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(table)
                    .where(table.c.projectName == ("Latest" if dirty else "New"))
                )
                == fanout
            )
            assert (
                await connection.scalar(
                    select(func.count()).select_from(pending_calculations)
                )
                == 0
            )
            completed = (
                (
                    await connection.execute(
                        select(jobs).where(jobs.c.handler == "calculations.rebuild")
                    )
                )
                .mappings()
                .all()
            )
            assert len(completed) == (2 if dirty else 1)
            assert all(row["status"] == "succeeded" for row in completed)
            assert all(row["processed"] == fanout for row in completed)
        assert not (await reader.get("CalcItem", ids[0])).pending_calculations

    run_identity_scenario(scenario, timeout=180)
