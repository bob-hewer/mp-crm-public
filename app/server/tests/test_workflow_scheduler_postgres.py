"""Optional HTTP routing hints never move configuration failures to the prior node."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.execution.routing import recipient_key
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.execution.tables import jobs
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.workflow_http import WorkflowHttpWorker
from tests.execution_support import next_job, setup
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("field", ["url", "body"])
def test_http_configuration_failure_belongs_to_http_step(field: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        harness.settings.workflow_http_origins = ("https://example.test",)
        actor, _ = await setup(harness)
        config: dict[str, object] = {"url": "https://example.test/hook"}
        config[field] = {"$ref": "input.missing"}
        admin = await harness.container.get(WorkflowAdministration)
        workflow = uuid4()
        await admin.save(
            actor.id,
            workflow,
            0,
            "HTTP failure",
            {
                "name": "HTTP failure",
                "trigger": {"kind": "action"},
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {
                            "id": "http",
                            "kind": "http",
                            "label": "HTTP",
                            "config": config,
                        },
                    ],
                    "edges": [{"source": "start", "target": "http"}],
                },
            },
        )
        await admin.publish(actor.id, workflow, 1)
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(actor.id, workflow, "bad-http-config", {})
        worker = await harness.container.get(WorkerHost)
        assert (await next_job(worker.once)).status == "succeeded"
        async with harness.database.engine.connect() as connection:
            queued = (
                await connection.execute(
                    select(jobs.c.status, jobs.c.recipient_key).where(
                        jobs.c.handler == "workflow.http"
                    )
                )
            ).one()
        assert queued.status == "queued"
        assert queued.recipient_key == (
            None if field == "url" else recipient_key("https://example.test/hook")
        )
        http = await harness.container.get(WorkflowHttpWorker)
        assert (await next_job(http.once)).status == "failed"
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "failed"
        history = result["steps"]
        assert is_object_array(history)
        outcomes: list[tuple[object, object]] = []
        for step in history:
            assert is_string_object(step)
            outcomes.append((step["nodeId"], step["status"]))
        assert outcomes == [
            ("start", "succeeded"),
            ("http", "failed"),
        ]

    run_identity_scenario(scenario)
