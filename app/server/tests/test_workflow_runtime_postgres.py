from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import select, update

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.execution.errors import RetryableJobError
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.orm.database import Database
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.workflows.tables import steps
from mp_crm.records.errors import ValueValidationError, VersionConflictError
from mp_crm.records.reader import RecordReader
from mp_crm.workers.host import WorkerHost
from tests.execution_support import (
    OBJECT,
    ExpectedRollbackError,
    next_job,
    pending_jobs,
    setup,
)
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from dishka import AsyncContainer
    from pydantic import JsonValue

    from mp_crm.core.workflows.execution_models import CompletedTransition, WorkflowRun
    from mp_crm.core.workflows.machine import Checkpoint
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EXPECTED_STEPS = 4
EXPECTED_RECORDS = 2


def definition(*, automatic_version: bool = False) -> dict[str, object]:
    return {
        "name": "Create and edit",
        "trigger": {"kind": "action"},
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "create",
                    "kind": "create",
                    "label": "Create",
                    "config": {
                        "objectKey": OBJECT,
                        "values": {"name": {"$ref": "input.name"}},
                    },
                },
                {
                    "id": "update",
                    "kind": "update",
                    "label": "Update",
                    "config": {
                        "objectKey": OBJECT,
                        "recordId": {"$ref": "steps.create.id"},
                        **(
                            {}
                            if automatic_version
                            else {"expectedVersion": {"$ref": "steps.create.version"}}
                        ),
                        "values": {"quantity": 7},
                    },
                },
                {
                    "id": "end",
                    "kind": "end",
                    "label": "End",
                    "config": {"result": {"$ref": "steps.update"}},
                },
            ],
            "edges": [
                {"source": "start", "target": "create"},
                {"source": "create", "target": "update"},
                {"source": "update", "target": "end"},
            ],
        },
    }


async def publish(
    harness: IdentityHarness, actor_id: UUID, *, automatic_version: bool = False
) -> UUID:
    service = await harness.container.get(WorkflowAdministration)
    workflow_id = uuid4()
    await service.save(
        actor_id,
        workflow_id,
        0,
        "Create and edit",
        definition(automatic_version=automatic_version),
    )
    await service.publish(actor_id, workflow_id, 1)
    return workflow_id


async def finish(container: AsyncContainer) -> None:
    worker = await container.get(WorkerHost)
    database = await container.get(Database)
    handlers = (await container.get(HandlerRegistry)).keys()

    async def pending_work() -> bool:
        return await pending_jobs(database, handlers)

    for _ in range(20):
        result = await next_job(worker.once, pending_work=pending_work)
        if result.status == "idle":
            return
        assert result.status == "succeeded"
    pytest.fail("Workflow did not drain its queue")


@pytest.mark.parametrize("automatic_version", [False, True])
def test_workflow_worker_commits_steps_and_pins_published_version(
    *, automatic_version: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow_id = await publish(
            harness, actor.id, automatic_version=automatic_version
        )
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(actor.id, workflow_id, "invoke", {"name": "Created"})
        assert run.status == "queued"
        assert (
            await service.invoke(actor.id, workflow_id, "invoke", {"name": "Created"})
        ).id == run.id
        with pytest.raises(VersionConflictError):
            await service.invoke(actor.id, workflow_id, "invoke", {"name": "Different"})
        administration = await harness.container.get(WorkflowAdministration)
        await administration.save(
            actor.id, workflow_id, 2, "New", {**definition(), "name": "New"}
        )
        await administration.publish(actor.id, workflow_id, 3)
        await finish(harness.container)
        result = await service.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        assert result["versionId"] == str(run.version_id)
        assert result["transitions"] == EXPECTED_STEPS
        reader = await harness.container.get(RecordReader)
        assert await reader.count(OBJECT) == EXPECTED_RECORDS
        async with harness.database.engine.connect() as connection:
            assert (
                len(
                    (
                        await connection.execute(
                            select(steps).where(steps.c.run_id == run.id)
                        )
                    ).all()
                )
                == EXPECTED_STEPS
            )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("automatic", [True, False])
def test_failed_segment_checkpoint_rolls_back_records_and_history(
    monkeypatch: pytest.MonkeyPatch,
    *,
    automatic: bool,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow_id = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        worker = await harness.container.get(WorkerHost)
        run = await service.invoke(
            actor.id, workflow_id, "rollback", {"name": "Created"}
        )
        repository = await harness.container.get(IWorkflowExecutionRepository)
        original = repository.checkpoint
        failed = False

        async def fail_after_checkpoint(
            current: WorkflowRun,
            checkpoint: Checkpoint,
            output: JsonValue = None,
            following: tuple[CompletedTransition, ...] = (),
        ) -> WorkflowRun:
            nonlocal failed
            changed = await original(current, checkpoint, output, following)
            if not failed:
                assert checkpoint.transitions == EXPECTED_STEPS
                assert len(following) == EXPECTED_STEPS - 1
                failed = True
                if automatic:
                    raise RetryableJobError
                raise ExpectedRollbackError
            return changed

        monkeypatch.setattr(repository, "checkpoint", fail_after_checkpoint)
        assert (await next_job(worker.once)).status == (
            "queued" if automatic else "failed"
        )
        reader = await harness.container.get(RecordReader)
        assert await reader.count(OBJECT) == 1  # failed create rolled back
        assert failed
        assert (await service.get(actor.id, run.id))["transitions"] == 0
        async with harness.database.engine.connect() as connection:
            recorded = await connection.scalars(
                select(steps.c.node_id).where(steps.c.run_id == run.id)
            )
            assert list(recorded) == ["start"]
        if automatic:
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    update(jobs)
                    .where(jobs.c.status == "queued")
                    .values(run_at=jobs.c.created_at)
                )
        else:
            revision = (await service.get(actor.id, run.id))["revision"]
            assert isinstance(revision, int)
            retried = await service.control(actor.id, run.id, revision, retry=True)
            assert retried.status == "queued"
            with pytest.raises(VersionConflictError):
                await service.control(actor.id, run.id, revision, retry=True)
        await finish(harness.container)
        assert await reader.count(OBJECT) == EXPECTED_RECORDS
        result = await service.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        assert result["transitions"] == EXPECTED_STEPS
        async with harness.database.engine.connect() as connection:
            effects = await connection.scalars(
                select(steps.c.node_id)
                .where(
                    steps.c.run_id == run.id, steps.c.node_id.in_(["create", "update"])
                )
                .order_by(steps.c.revision)
            )
            assert list(effects) == ["create", "update"]

    run_identity_scenario(scenario)


def test_workflow_cancellation_prevents_queued_record_effect() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow_id = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(actor.id, workflow_id, "cancel", {"name": "Never"})
        cancelled = await service.control(actor.id, run.id, run.revision, retry=False)
        assert cancelled.status == "cancelled"
        await finish(harness.container)
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 1

    run_identity_scenario(scenario)


def test_workflow_foreach_survives_new_application_container() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        administration = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        graph: dict[str, object] = {
            "name": "Each",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "each",
                        "kind": "foreach",
                        "label": "Each",
                        "config": {"items": {"$ref": "input.names"}},
                        "body": {
                            "nodes": [
                                {"id": "start", "kind": "trigger", "label": "Start"},
                                {
                                    "id": "create",
                                    "kind": "create",
                                    "label": "Create",
                                    "config": {
                                        "objectKey": OBJECT,
                                        "values": {"name": {"$ref": "item"}},
                                    },
                                },
                                {
                                    "id": "end",
                                    "kind": "end",
                                    "label": "End",
                                    "config": {"result": {"$ref": "steps.create.id"}},
                                },
                            ],
                            "edges": [
                                {"source": "start", "target": "create"},
                                {"source": "create", "target": "end"},
                            ],
                        },
                    },
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "End",
                        "config": {"result": {"$ref": "steps.each"}},
                    },
                ],
                "edges": [
                    {"source": "start", "target": "each"},
                    {"source": "each", "target": "end"},
                ],
            },
        }
        await administration.save(actor.id, workflow_id, 0, "Each", graph)
        await administration.publish(actor.id, workflow_id, 1)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(
            actor.id, workflow_id, "foreach", {"names": ["One", "Two"]}
        )
        assert run.status == "queued"
        restarted = create_container(harness.settings)
        try:
            await finish(restarted)
        finally:
            await restarted.close()
        result = await service.get(actor.id, run.id, limit=1)
        assert result["status"] == "succeeded"
        assert result["hasMoreSteps"] is True
        identifiers = result["result"]
        assert is_object_array(identifiers)
        assert len(identifiers) == EXPECTED_RECORDS
        assert identifiers[0] != identifiers[1]
        assert result["finishedAt"] is not None

    run_identity_scenario(scenario)


def test_workflow_worker_rechecks_blocked_actor() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow_id = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(actor.id, workflow_id, "blocked", {"name": "Never"})
        accounts = await harness.container.get(IAccountRepository)
        uow = await harness.container.get(IUnitOfWork)
        # Trusted fixture changes the actor after invocation in the isolated schema.
        await uow.execute(
            lambda: accounts.set_blocked(actor, blocked=True, actor_id=actor.id)
        )
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "failed"
        repository = await harness.container.get(IWorkflowExecutionRepository)
        assert (await uow.execute(lambda: repository.get(run.id))).status == "failed"
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 1

    run_identity_scenario(scenario)


def test_publication_rejects_text_output_mapped_to_integer() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        administration = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        draft: dict[str, object] = {
            "name": "Invalid mapping",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "create",
                        "kind": "create",
                        "label": "Create",
                        "config": {"objectKey": OBJECT, "values": {"name": "Text"}},
                    },
                    {
                        "id": "update",
                        "kind": "update",
                        "label": "Update",
                        "config": {
                            "objectKey": OBJECT,
                            "recordId": {"$ref": "steps.create.id"},
                            "values": {
                                "quantity": {"$ref": "steps.create.values.name"}
                            },
                        },
                    },
                ],
                "edges": [
                    {"source": "start", "target": "create"},
                    {"source": "create", "target": "update"},
                ],
            },
        }
        await administration.save(actor.id, workflow_id, 0, "Invalid mapping", draft)
        with pytest.raises(ValueValidationError):
            await administration.publish(actor.id, workflow_id, 1)

    run_identity_scenario(scenario)


def test_workflow_read_over_one_page_runs_through_worker() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, initial = await setup(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        uow = await harness.container.get(IUnitOfWork)

        async def seed() -> None:
            for index in range(105):
                await commands.create(
                    actor.id,
                    OBJECT,
                    RecordCreate(
                        initial.model_revision,
                        {"name": f"Row {index:03}", "quantity": 2},
                    ),
                )

        await uow.execute(seed)
        administration = await harness.container.get(WorkflowAdministration)
        service = await harness.container.get(WorkflowExecutions)
        for limit in (101, 500):
            workflow_id = uuid4()
            await administration.save(
                actor.id,
                workflow_id,
                0,
                "Read pages",
                {
                    "name": "Read pages",
                    "trigger": {"kind": "action"},
                    "graph": {
                        "nodes": [
                            {"id": "start", "kind": "trigger", "label": "Start"},
                            {
                                "id": "read",
                                "kind": "read",
                                "label": "Read",
                                "config": {
                                    "objectKey": OBJECT,
                                    "limit": limit,
                                    "offset": 3,
                                    "sortField": "name",
                                    "sortDirection": "desc",
                                    "filters": [
                                        {
                                            "field": "quantity",
                                            "op": "eq",
                                            "value": 2,
                                        }
                                    ],
                                },
                            },
                            {
                                "id": "end",
                                "kind": "end",
                                "label": "End",
                                "config": {
                                    "result": {"$ref": "steps.read"},
                                },
                            },
                        ],
                        "edges": [
                            {"source": "start", "target": "read"},
                            {"source": "read", "target": "end"},
                        ],
                    },
                },
            )
            await administration.publish(actor.id, workflow_id, 1)
            run = await service.invoke(actor.id, workflow_id, f"read-{limit}", {})
            await finish(harness.container)
            result = (await service.get(actor.id, run.id))["result"]
            assert is_string_object(result)
            assert result["total"] == len(range(105))
            items = result["items"]
            assert is_object_array(items)
            assert [item["values"] for item in items if is_string_object(item)] == [
                {"name": f"Row {index:03}", "quantity": 2, "tags": []}
                for index in list(reversed(range(105)))[3 : 3 + limit]
            ]

    run_identity_scenario(scenario)
