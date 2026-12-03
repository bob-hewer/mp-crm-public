"""List projections match public detail without hydrating execution state."""

from __future__ import annotations

from typing import TYPE_CHECKING
from unittest.mock import patch

import pytest

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.workers.host import WorkerHost
from tests.execution_support import setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish, publish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_history_and_job_summaries_match_detail_without_decoding() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        runs = await harness.container.get(IWorkflowExecutionRepository)
        jobs = await harness.container.get(IJobRepository)
        admin = await harness.container.get(JobAdministration)
        uow = await harness.container.get(IUnitOfWork)
        run = await service.invoke(actor.id, workflow, "summary", {"name": "Summary"})
        job_id = run.job_id
        assert job_id is not None
        job = await uow.execute(lambda: jobs.get(job_id))
        with patch(
            "mp_crm.orm.execution.queue._job", side_effect=AssertionError("Full job")
        ):
            assert await admin.list(actor.id) == (job.public(),)
        for completed in (False, True):
            if completed:
                await finish(await harness.container.get(WorkerHost))
            expected = await uow.execute(lambda: runs.get(run.id))
            with patch(
                "mp_crm.orm.workflows.executions.decode_checkpoint",
                side_effect=AssertionError("Full checkpoint"),
            ):
                assert await service.page(actor.id, workflow) == (expected.public(),)
                assert await service.page(actor.id, workflow, offset=1) == ()

    run_identity_scenario(scenario)
