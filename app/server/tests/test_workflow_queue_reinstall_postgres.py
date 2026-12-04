"""Reinstalling a public release preserves pending durable workflow work."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import select

from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.execution.tables import SCHEMA_REVISION, marker
from mp_crm.orm.workflows.tables import runs
from mp_crm.records.reader import RecordReader
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, next_job, setup
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_publication_validation_postgres import snapshot
from tests.test_workflow_runtime_postgres import finish, publish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
VERSION = "0.1.0-alpha.1"
EXPECTED_RECORDS = 2


def test_pending_workflow_and_its_replay_survive_reinstall() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        owner = await migrator(harness)
        await owner.migrate(VERSION)
        workflow_id = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(
            actor.id, workflow_id, "queue-reinstall", {"name": "Once"}
        )
        worker = await harness.container.get(WorkerHost)
        assert (await next_job(worker.once)).status == "succeeded"
        async with harness.database.engine.connect() as connection:
            before = await connection.run_sync(snapshot)

        assert not (await owner.plan(VERSION)).changed_tables
        assert not await owner.migrate(VERSION)
        async with harness.database.engine.connect() as connection:
            assert await connection.scalar(select(marker.c.revision)) == SCHEMA_REVISION
            assert await connection.run_sync(snapshot) == before

        await finish(harness.container)
        result = await service.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        assert result["versionId"] == str(run.version_id)
        assert (
            await (await harness.container.get(RecordReader)).count(OBJECT)
            == EXPECTED_RECORDS
        )
        replay = await service.invoke(
            actor.id, workflow_id, "queue-reinstall", {"name": "Once"}
        )
        assert replay.id == run.id
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(runs.c.id).where(runs.c.id == run.id))
                == run.id
            )

    run_identity_scenario(scenario, timeout=90)
