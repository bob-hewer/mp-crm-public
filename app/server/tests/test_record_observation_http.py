"""Technical detail refreshes retain ACL without repeating business observations."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, history, setup
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OBSERVED_READS = 2


def test_open_and_api_reads_observe_but_refreshes_do_not() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        await login_client(client)
        workflow_id = uuid4()
        workflows = await harness.container.get(WorkflowAdministration)
        await workflows.save(
            actor.id,
            workflow_id,
            0,
            "Read",
            {
                "name": "Read",
                "trigger": {"kind": "read", "object_key": OBJECT},
                "graph": {
                    "nodes": [{"id": "start", "kind": "trigger", "label": "Start"}],
                    "edges": [],
                },
            },
        )
        await workflows.publish(actor.id, workflow_id, 1)
        url = f"/api/records/{OBJECT}/{record.id}"
        for suffix in ("?observe=true", *("?observe=false" for _ in range(5)), ""):
            response = await client.get(url + suffix)
            assert response.is_success, response.text
            assert response.json()["id"] == str(record.id)
        observations = [
            row
            for row in await history(harness, record.id)
            if row["type"] == "record.read"
        ]
        assert len(observations) == OBSERVED_READS
        await finish(await harness.container.get(WorkerHost))
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            actor.id, workflow_id
        )
        assert len(runs) == OBSERVED_READS

    run_http_scenario(scenario)
