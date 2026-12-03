from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import (
    RecordCreate,
    RecordPatch,
    RecordVersionChange,
)
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, ExpectedRollbackError, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness
pytestmark = pytest.mark.integration


@pytest.mark.parametrize("kind", ["create", "read", "update", "delete"])
def test_record_event_pins_version_and_starts_once_after_commit(kind: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        workflow_id = uuid4()
        admin = await harness.container.get(WorkflowAdministration)
        definition: dict[str, object] = {
            "name": "Event",
            "trigger": {"kind": kind, "object_key": OBJECT},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "End",
                        "config": {"result": {"$ref": "input.event"}},
                    },
                ],
                "edges": [{"source": "start", "target": "end"}],
            },
        }
        await admin.save(actor.id, workflow_id, 0, "Event", definition)
        published = await admin.publish(actor.id, workflow_id, 1)
        commands = await harness.container.get(AuthorizedRecordCommands)
        with actor_context(actor.id):
            if kind == "create":
                record = await commands.create(
                    actor.id,
                    OBJECT,
                    RecordCreate(record.model_revision, {"name": "Created"}),
                )
            elif kind == "read":
                queries = await harness.container.get(AuthorizedRecordQueries)
                await queries.get(actor.id, OBJECT, record.id, observe=True)
            elif kind == "update":
                record = await commands.update(
                    actor.id,
                    OBJECT,
                    record.id,
                    RecordPatch(
                        record.version, record.model_revision, {"name": "Changed"}
                    ),
                )
            else:
                await commands.delete(
                    actor.id,
                    OBJECT,
                    record.id,
                    RecordVersionChange(record.version, record.model_revision),
                )
        await admin.save(actor.id, workflow_id, 2, "New", {**definition, "name": "New"})
        await admin.publish(actor.id, workflow_id, 3)
        await finish(await harness.container.get(WorkerHost))
        executions = await harness.container.get(WorkflowExecutions)
        runs = await executions.page(actor.id, workflow_id)
        assert len(runs) == 1
        assert runs[0]["versionId"] == published["publishedVersionId"]
        assert runs[0]["status"] == "succeeded"
        assert isinstance(runs[0]["result"], dict)
        assert runs[0]["result"]["recordId"] == str(record.id)
        assert runs[0]["result"]["version"] == 1

    run_identity_scenario(scenario)


def test_rollback_does_not_deliver_workflow_event() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        workflow_id = uuid4()
        admin = await harness.container.get(WorkflowAdministration)
        await admin.save(
            actor.id,
            workflow_id,
            0,
            "Event",
            {
                "name": "Event",
                "trigger": {"kind": "update", "object_key": OBJECT},
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {"id": "end", "kind": "end", "label": "End"},
                    ],
                    "edges": [{"source": "start", "target": "end"}],
                },
            },
        )
        await admin.publish(actor.id, workflow_id, 1)
        commands = await harness.container.get(AuthorizedRecordCommands)

        async def rollback() -> None:
            await commands.update(
                actor.id,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version, record.model_revision, {"name": "Rollback"}
                ),
            )
            raise ExpectedRollbackError

        with actor_context(actor.id), pytest.raises(ExpectedRollbackError):
            await (await harness.container.get(IUnitOfWork)).execute(rollback)
        await finish(await harness.container.get(WorkerHost))
        assert (
            await (await harness.container.get(WorkflowExecutions)).page(
                actor.id, workflow_id
            )
            == ()
        )

    run_identity_scenario(scenario)


@pytest.mark.parametrize("kind", ["create", "update", "read", "delete"])
def test_event_filters_match_originating_snapshot(kind: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        event: dict[str, object] = {
            "filters": [{"field": "name", "op": "eq", "value": "Match"}]
        }
        if kind in {"create", "update"}:
            event["fields"] = ["name"]
        definition: dict[str, object] = {
            "name": "Filtered",
            "trigger": {"kind": kind, "object_key": OBJECT, "config": {"event": event}},
            "graph": {
                "nodes": [{"id": "start", "kind": "trigger", "label": "Start"}],
                "edges": [],
            },
        }
        await admin.save(actor.id, workflow_id, 0, "Filtered", definition)
        await admin.publish(actor.id, workflow_id, 1)
        commands = await harness.container.get(AuthorizedRecordCommands)
        queries = await harness.container.get(AuthorizedRecordQueries)
        with actor_context(actor.id):
            if kind == "create":
                await commands.create(
                    actor.id,
                    OBJECT,
                    RecordCreate(record.model_revision, {"name": "No match"}),
                )
                await commands.create(
                    actor.id,
                    OBJECT,
                    RecordCreate(record.model_revision, {"name": "Match"}),
                )
            else:
                if kind == "read":
                    await queries.get(actor.id, OBJECT, record.id, observe=True)
                record = await commands.update(
                    actor.id,
                    OBJECT,
                    record.id,
                    RecordPatch(
                        record.version, record.model_revision, {"name": "Match"}
                    ),
                )
                if kind == "read":
                    await queries.get(actor.id, OBJECT, record.id, observe=True)
                elif kind == "delete":
                    await commands.delete(
                        actor.id,
                        OBJECT,
                        record.id,
                        RecordVersionChange(record.version, record.model_revision),
                    )
                if kind == "update":
                    await commands.update(
                        actor.id,
                        OBJECT,
                        record.id,
                        RecordPatch(
                            record.version, record.model_revision, {"quantity": 2}
                        ),
                    )
        await finish(await harness.container.get(WorkerHost))
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            actor.id, workflow_id
        )
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"

    run_identity_scenario(scenario)
