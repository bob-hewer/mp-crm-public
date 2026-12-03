"""Jobs cancellation finalizes the current workflow and its human Task atomically."""

from __future__ import annotations

from dataclasses import dataclass
from http import HTTPStatus
from typing import TYPE_CHECKING, Literal
from uuid import uuid4

import pytest

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.errors import ExecutionConflictError
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.execution_models import WORKFLOW_HANDLER
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.http_models import HTTP_WORKFLOW_HANDLER
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.task_records import WorkflowTaskRecords
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import VersionConflictError
from mp_crm.workers.host import LEASE, WorkerHost
from tests.execution_support import ExpectedRollbackError, setup
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_workflow_runtime_postgres import finish, publish

if TYPE_CHECKING:
    import httpx

    from mp_crm.core.execution.models import JobRecord
    from mp_crm.core.workflows.execution_models import WorkflowRun
    from mp_crm.core.workflows.human_models import HumanTask
    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@dataclass(frozen=True)
class ResumedConflict:
    case: Case
    run: WorkflowRun
    task: HumanTask
    job: JobRecord


async def resumed_conflict(
    client: httpx.AsyncClient, harness: IdentityHarness
) -> ResumedConflict:
    case = await setup_access_scenario(client, harness)
    records = TaskTestRecords(client, case.admin_headers)
    list_id = await records.create("TaskList", name="Planning")
    task_id = await records.create("Task", name="Review", lists=[list_id])
    board_id = str(uuid4())
    url = f"/api/task-planning/lists/{list_id}/boards"
    response = await client.put(
        url,
        headers=case.admin_headers,
        json={
            "expectedRevision": 0,
            "boards": [
                {
                    "id": board_id,
                    "key": "review",
                    "name": "Review",
                    "allowedTypeIds": ["task", "meeting"],
                }
            ],
        },
    )
    assert response.is_success, response.text
    board = response.json()["boards"][0]
    definition: dict[str, object] = {
        "name": "Dispatch",
        "trigger": {"kind": "action"},
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "move",
                    "kind": "update",
                    "label": "Move",
                    "config": {
                        "objectKey": "Task",
                        "recordId": task_id,
                        "taskTransition": {
                            "listId": list_id,
                            "boardId": board_id,
                            "stageId": board["defaultStageId"],
                            "typeId": "task",
                        },
                    },
                },
            ],
            "edges": [{"source": "start", "target": "move"}],
        },
    }
    administration = await harness.container.get(WorkflowAdministration)
    executions = await harness.container.get(WorkflowExecutions)
    workflow = uuid4()
    await administration.save(case.admin_id, workflow, 0, "Dispatch", definition)
    await administration.publish(case.admin_id, workflow, 1)
    board["allowedTypeIds"] = ["meeting"]
    response = await client.put(
        url,
        headers=case.admin_headers,
        json={"expectedRevision": 1, "boards": [board]},
    )
    assert response.is_success, response.text
    run = await executions.invoke(case.admin_id, workflow, "cancel-resume", {})
    await finish(await harness.container.get(WorkerHost))
    human = await harness.container.get(WorkflowHumanTasks)
    pending = await human.pending(case.admin_id)
    assert len(pending) == 1
    task = pending[0]
    response = await client.post(
        f"/api/workflow-tasks/{task.id}/resolve",
        headers=case.admin_headers,
        json={"response": {"typeId": "meeting"}, "runRevision": task.run_revision},
    )
    assert response.is_success, response.text
    uow = await harness.container.get(IUnitOfWork)
    repository = await harness.container.get(IWorkflowExecutionRepository)
    resumed = await uow.execute(lambda: repository.get(run.id), read=True)
    assert resumed.status == "queued"
    assert resumed.job_id is not None
    jobs = await harness.container.get(JobAdministration)
    job = await jobs.get(case.admin_id, resumed.job_id)
    return ResumedConflict(case, resumed, task, job)


@pytest.mark.parametrize("running", [False, True])
def test_jobs_cancel_closes_resumed_conflict_and_fences_delivery(
    *, running: bool
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        conflict = await resumed_conflict(client, harness)
        case, run, task, job = conflict.case, conflict.run, conflict.task, conflict.job
        jobs = await harness.container.get(JobAdministration)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        queue = await harness.container.get(IJobRepository)
        claim = None
        if running:
            claim = await raw.execute(
                lambda: queue.claim((WORKFLOW_HANDLER,), uuid4(), LEASE)
            )
            assert claim is not None
            assert claim.job.id == job.id
            job = claim.job
        with pytest.raises(ExecutionConflictError):
            await jobs.cancel(case.admin_id, job.id, job.version + 1)
        cancelled_job = await jobs.cancel(case.admin_id, job.id, job.version)
        assert cancelled_job.status == "cancelled"
        executions = await harness.container.get(WorkflowExecutions)
        cancelled = await executions.get(case.admin_id, run.id)
        assert cancelled["status"] == "cancelled"
        assert cancelled["revision"] == run.revision + 1
        inbox = await client.get("/api/workflow-tasks", headers=case.admin_headers)
        assert inbox.json()["items"] == [], inbox.text
        ordinary = await client.get(
            f"/api/records/Task/{task.id}", headers=case.admin_headers
        )
        assert ordinary.json()["values"]["workflowStatus"] == "cancelled", ordinary.text
        repeated = await client.post(
            f"/api/workflow-tasks/{task.id}/resolve",
            headers=case.admin_headers,
            json={"response": {"typeId": "meeting"}, "runRevision": task.run_revision},
        )
        assert repeated.status_code == HTTPStatus.CONFLICT, repeated.text
        assert (
            await jobs.cancel(case.admin_id, job.id, cancelled_job.version)
            == cancelled_job
        )
        assert (await executions.get(case.admin_id, run.id))[
            "revision"
        ] == run.revision + 1
        worker = await harness.container.get(WorkerHost)
        if claim is not None:
            assert (await worker.execute_claim(claim)).status == "lease_lost"
        assert (await worker.once()).status == "idle"
        # Retrying the obsolete delivery cannot revive the cancelled checkpoint.
        await jobs.retry(case.admin_id, job.id, cancelled_job.version)
        assert (await worker.once()).status == "failed"
        assert (await executions.get(case.admin_id, run.id))["status"] == "cancelled"
        assert not await (await harness.container.get(WorkflowHumanTasks)).pending(
            case.admin_id
        )

    run_http_scenario(scenario)


def test_cleanup_failure_rolls_back_queue_checkpoint_and_task(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        conflict = await resumed_conflict(client, harness)
        jobs = await harness.container.get(JobAdministration)
        original = WorkflowTaskRecords.finish

        async def fail_after_finish(self: WorkflowTaskRecords, task: HumanTask) -> None:
            await original(self, task)
            raise ExpectedRollbackError

        with monkeypatch.context() as patch:
            patch.setattr(WorkflowTaskRecords, "finish", fail_after_finish)
            with pytest.raises(ExpectedRollbackError):
                await jobs.cancel(
                    conflict.case.admin_id, conflict.job.id, conflict.job.version
                )
        stored = await jobs.get(conflict.case.admin_id, conflict.job.id)
        assert stored.status == "queued"
        assert stored.version == conflict.job.version
        runs = await harness.container.get(WorkflowExecutions)
        current = await runs.get(conflict.case.admin_id, conflict.run.id)
        assert current["status"] == "queued"
        assert current["revision"] == conflict.run.revision
        human = await harness.container.get(WorkflowHumanTasks)
        assert [task.id for task in await human.pending(conflict.case.admin_id)] == [
            conflict.task.id
        ]
        ordinary = await client.get(
            f"/api/records/Task/{conflict.task.id}",
            headers=conflict.case.admin_headers,
        )
        assert ordinary.json()["values"]["workflowStatus"] == "form"

    run_http_scenario(scenario)


@pytest.mark.parametrize("http", [False, True])
def test_jobs_cancel_finalizes_current_step_for_both_delivery_lanes(
    *, http: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        definition: dict[str, object] = {
            "name": "Cancel delivery",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "http",
                        "kind": "http",
                        "label": "HTTP",
                        "config": {"url": "https://example.test"},
                    },
                ],
                "edges": [{"source": "start", "target": "http"}],
            },
        }
        harness.settings.workflow_http_origins = ("https://example.test",)
        admin = await harness.container.get(WorkflowAdministration)
        executions = await harness.container.get(WorkflowExecutions)
        workflow = uuid4()
        await admin.save(actor.id, workflow, 0, "Cancel delivery", definition)
        await admin.publish(actor.id, workflow, 1)
        run = await executions.invoke(actor.id, workflow, "cancel-delivery", {})
        if http:
            assert (
                await (await harness.container.get(WorkerHost)).once()
            ).status == "succeeded"
        repository = await harness.container.get(IWorkflowExecutionRepository)
        uow = await harness.container.get(IUnitOfWork)
        current = await uow.execute(lambda: repository.get(run.id), read=True)
        assert current.job_id is not None
        jobs = await harness.container.get(JobAdministration)
        job = await jobs.get(actor.id, current.job_id)
        assert job.handler == (HTTP_WORKFLOW_HANDLER if http else WORKFLOW_HANDLER)
        await jobs.cancel(actor.id, job.id, job.version)
        cancelled = await uow.execute(lambda: repository.get(run.id), read=True)
        assert cancelled.checkpoint.status == "cancelled"
        assert cancelled.revision == current.revision + 1
        assert cancelled.job_id is None

    run_identity_scenario(scenario)


@pytest.mark.parametrize("operation", ["reply", "cancel"])
def test_legacy_queue_cancel_is_reconciled_and_rejects_reply(
    operation: Literal["reply", "cancel"],
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        conflict = await resumed_conflict(client, harness)
        queue = await harness.container.get(IJobRepository)
        uow = await harness.container.get(IUnitOfWork)
        await uow.execute(lambda: queue.cancel(conflict.job.id, conflict.job.version))
        if operation == "reply":
            repeated = await client.post(
                f"/api/workflow-tasks/{conflict.task.id}/resolve",
                headers=conflict.case.admin_headers,
                json={
                    "response": {"typeId": "meeting"},
                    "runRevision": conflict.task.run_revision,
                },
            )
            assert repeated.status_code == HTTPStatus.CONFLICT, repeated.text
            return
        executions = await harness.container.get(WorkflowExecutions)
        with pytest.raises(VersionConflictError):
            await executions.control(
                conflict.case.admin_id,
                conflict.run.id,
                conflict.run.revision + 1,
                retry=False,
            )
        cancelled = await executions.control(
            conflict.case.admin_id,
            conflict.run.id,
            conflict.run.revision,
            retry=False,
        )
        assert cancelled.checkpoint.status == "cancelled"
        assert cancelled.revision == conflict.run.revision + 1
        assert not await (await harness.container.get(WorkflowHumanTasks)).pending(
            conflict.case.admin_id
        )
        ordinary = await client.get(
            f"/api/records/Task/{conflict.task.id}",
            headers=conflict.case.admin_headers,
        )
        assert ordinary.json()["values"]["workflowStatus"] == "cancelled"

    run_http_scenario(scenario)


def test_cancelling_obsolete_retried_delivery_keeps_current_run_live() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow = await publish(harness, actor.id)
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(
            actor.id, workflow, "old-delivery", {"name": "After retry"}
        )
        queue = await harness.container.get(IJobRepository)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        claim = await raw.execute(
            lambda: queue.claim((WORKFLOW_HANDLER,), uuid4(), LEASE)
        )
        assert claim is not None
        await raw.execute(
            lambda: queue.fail(claim, retryable=False, code="handler_failed")
        )
        current = await executions.control(actor.id, run.id, run.revision, retry=True)
        jobs = await harness.container.get(JobAdministration)
        failed = await jobs.get(actor.id, claim.job.id)
        obsolete = await jobs.retry(actor.id, failed.id, failed.version)
        await jobs.cancel(actor.id, obsolete.id, obsolete.version)
        unchanged = await executions.get(actor.id, run.id)
        assert unchanged["status"] == "queued"
        assert unchanged["revision"] == current.revision
        assert unchanged["jobId"] == str(current.job_id)
        await finish(await harness.container.get(WorkerHost))
        assert (await executions.get(actor.id, run.id))["status"] == "succeeded"

    run_identity_scenario(scenario)
