"""Compact state keeps pinned identity and transaction/restart guarantees on PG."""

from __future__ import annotations

import json
from time import perf_counter
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import event, select, update

from mp_crm.bootstrap.container import create_container
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.definition import Definition, Node, Trigger
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.machine import Checkpoint, advance
from mp_crm.orm.workflows import executions as persistence
from mp_crm.orm.workflows.tables import runs
from mp_crm.workers.host import WorkerHost
from tests.execution_support import ExpectedRollbackError, next_job, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_checkpoints import loop_graph
from tests.test_workflow_runtime_postgres import finish
from tests.test_workflow_subscription_selector_postgres import seed_published

if TYPE_CHECKING:
    from pydantic import JsonValue
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.core.workflows.execution_models import WorkflowRun
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CHECKPOINT_FORMAT = 2


@pytest.mark.parametrize("restart_at", [0, 1, 2])
def test_nested_compact_run_survives_two_restarts_and_keeps_original_version(
    restart_at: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        administration = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        pause = Node(
            id="review",
            kind="approval",
            label="Review item",
            config={"title": "Review item", "assigneeId": str(actor.id)},
        )
        definition: dict[str, object] = {
            "name": "Nested compact checkpoint",
            "trigger": {"kind": "action"},
            "graph": loop_graph(nested=True, pause=pause).model_dump(mode="json"),
        }
        await administration.save(
            actor.id, workflow_id, 0, "Nested compact checkpoint", definition
        )
        await administration.publish(actor.id, workflow_id, 1)
        service = await harness.container.get(WorkflowExecutions)
        rows: list[JsonValue] = [[1, 2], [3, 4]]
        run = await service.invoke(actor.id, workflow_id, "nested", {"rows": rows})
        # Pure nested steps commit atomically. Human approvals are durable
        # boundaries at which the worker can actually restart within a loop.
        for segment, approvals in enumerate((restart_at, 1, 3 - restart_at)):
            restarted = create_container(harness.settings)
            try:
                tasks = await restarted.get(WorkflowHumanTasks)
                await finish(restarted)
                for _ in range(approvals):
                    [pending] = await tasks.pending(actor.id)
                    await tasks.resolve(actor.id, pending.id, {"approved": True})
                    await finish(restarted)
                if segment == 0:
                    assert (await service.get(actor.id, run.id))["status"] == "waiting"
                    replacement = {**definition, "name": "New publication"}
                    await administration.save(
                        actor.id, workflow_id, 2, "New publication", replacement
                    )
                    published = await administration.publish(actor.id, workflow_id, 3)
                    assert published["publishedVersionId"] != str(run.version_id)
            finally:
                await restarted.close()
        result = await service.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        assert result["result"] == rows
        assert result["versionId"] == str(run.version_id)
        async with harness.database.engine.connect() as connection:
            source = await connection.scalar(
                select(runs.c.checkpoint_json).where(runs.c.id == run.id)
            )
        assert source is not None
        document = json.loads(source)
        assert document["format_version"] == CHECKPOINT_FORMAT
        assert document["version_id"] == str(run.version_id)
        assert all(
            "graph" not in frame and "items" not in frame
            for frame in document["frames"]
        )

    run_identity_scenario(scenario, timeout=60)


def test_checkpoint_update_has_no_decode_and_rolls_back_atomically() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        administration = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        definition: dict[str, object] = {
            "name": "Rollback compact state",
            "trigger": {"kind": "action"},
            "graph": loop_graph().model_dump(mode="json"),
        }
        await administration.save(
            actor.id, workflow_id, 0, "Rollback compact state", definition
        )
        await administration.publish(actor.id, workflow_id, 1)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(actor.id, workflow_id, "rollback", {"rows": [1, 2]})
        repository = await harness.container.get(IWorkflowExecutionRepository)
        uow = await harness.container.get(IUnitOfWork)

        async def rollback() -> None:
            loaded = await repository.get(run.id, lock=True)
            with patch.object(
                persistence, "decode_checkpoint", wraps=persistence.decode_checkpoint
            ) as decode:
                updated = await repository.checkpoint(
                    loaded, advance(loaded.checkpoint)
                )
                assert decode.call_count == 0
                assert updated.revision == loaded.revision + 1
                assert updated.checkpoint.transitions == 1
                assert updated.finished_at is None
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await uow.execute(rollback)
        unchanged = await uow.execute(lambda: repository.get(run.id))
        assert unchanged.revision == run.revision
        assert unchanged.checkpoint.transitions == 0
        # A pre-change row is readable and converted by the next committed step.
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(runs)
                .where(runs.c.id == run.id)
                .values(checkpoint_json=run.checkpoint.model_dump_json())
            )
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "succeeded"
        async with harness.database.engine.connect() as connection:
            source = await connection.scalar(
                select(runs.c.checkpoint_json).where(runs.c.id == run.id)
            )
        assert source is not None
        assert json.loads(source)["format_version"] == CHECKPOINT_FORMAT

    run_identity_scenario(scenario)


@pytest.mark.parametrize("count", [10, 100, 500])
def test_compact_checkpoint_postgres_measurements(count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definition = Definition(
            name=f"Measured compact loop {count}",
            trigger=Trigger(kind="action"),
            graph=loop_graph(),
        )
        version_id = (await seed_published(harness, [definition]))[0]
        repository = await harness.container.get(IWorkflowExecutionRepository)
        uow = await harness.container.get(IUnitOfWork)
        version = await uow.execute(lambda: repository.version(version_id))
        run = await uow.execute(
            lambda: repository.create(
                version,
                uuid4(),
                "measurement",
                "measurement",
                Checkpoint.begin(definition.graph, {"rows": list(range(count))}),
            )
        )
        statement_count = 0
        inside_seconds = 0.0
        wall_started = perf_counter()

        def observe(
            _connection: Connection,
            _cursor: object,
            _statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: bool,  # noqa: FBT001 - SQLAlchemy event signature.
        ) -> None:
            nonlocal statement_count
            statement_count += 1

        async def step() -> WorkflowRun:
            nonlocal inside_seconds
            started = perf_counter()
            current = await repository.get(run.id, lock=True)
            result = await repository.checkpoint(current, advance(current.checkpoint))
            inside_seconds += perf_counter() - started
            return result

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        try:
            with (
                patch.object(
                    Definition,
                    "model_validate_json",
                    wraps=Definition.model_validate_json,
                ) as validate,
                patch.object(
                    persistence,
                    "encode_checkpoint",
                    wraps=persistence.encode_checkpoint,
                ) as encode,
                patch.object(
                    persistence,
                    "decode_checkpoint",
                    wraps=persistence.decode_checkpoint,
                ) as decode,
            ):
                while run.checkpoint.status == "running":
                    run = await uow.execute(step)
                validations = validate.call_count
                encodes, decodes = encode.call_count, decode.call_count
        finally:
            event.remove(engine, "before_cursor_execute", observe)
        assert run.checkpoint.result == list(range(count))
        assert validations == 0
        assert encodes == run.checkpoint.transitions
        assert decodes == run.checkpoint.transitions
        print(  # noqa: T201 - reproducible PG evidence with pytest -s.
            json.dumps(
                {
                    "iterations": count,
                    "transitions": run.checkpoint.transitions,
                    "definitionValidationsAfterWarmup": validations,
                    "checkpointEncodes": encodes,
                    "checkpointDecodes": decodes,
                    "sqlStatements": statement_count,
                    "stepInsideTransactionMs": round(inside_seconds * 1000, 3),
                    "wallIncludingTransactionsMs": round(
                        (perf_counter() - wall_started) * 1000, 3
                    ),
                }
            )
        )

    run_identity_scenario(scenario, timeout=180)
