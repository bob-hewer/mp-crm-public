from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.workers.host import WorkerHost
from tests.test_auth_postgres import run_http_scenario
from tests.test_relations_postgres import (
    RelationTestMutation,
    change_test_record,
    create_test_record,
    prepare_test_records,
)
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("kind", ["relate", "unrelate"])
def test_relation_occurrence_starts_published_workflow(kind: str) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        source = await create_test_record(client, case)
        target = await create_test_record(client, case, key="RelationTag")
        if kind == "unrelate":
            response = await change_test_record(
                client, case, "tags", source, RelationTestMutation(target)
            )
            assert response.is_success
            current = await client.get(
                f"/api/records/{source['objectKey']}/{source['id']}"
            )
            source = current.json()
        workflow_id = uuid4()
        admin = await harness.container.get(WorkflowAdministration)
        await admin.save(
            case.admin_id,
            workflow_id,
            0,
            "Relation event",
            {
                "name": "Relation event",
                "trigger": {"kind": kind, "object_key": source["objectKey"]},
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {
                            "id": "end",
                            "kind": "end",
                            "label": "End",
                            "config": {"result": {"$ref": "input.event.targetId"}},
                        },
                    ],
                    "edges": [{"source": "start", "target": "end"}],
                },
            },
        )
        await admin.publish(case.admin_id, workflow_id, 1)
        response = await change_test_record(
            client,
            case,
            "tags",
            source,
            RelationTestMutation(target, op="link" if kind == "relate" else "unlink"),
        )
        assert response.is_success
        await finish(await harness.container.get(WorkerHost))
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            case.admin_id, workflow_id
        )
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"
        assert runs[0]["result"] == target["id"]

    run_http_scenario(scenario)


@pytest.mark.parametrize("automatic_version", [False, True])
def test_workflow_relates_and_unrelates_using_record_versions(
    *, automatic_version: bool
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await prepare_test_records(client, harness)
        source = await create_test_record(client, case)
        target = await create_test_record(client, case, key="RelationTag")
        base: dict[str, object] = {
            "objectKey": source["objectKey"],
            "recordId": source["id"],
            "relationKey": "tags",
            "targetObject": target["objectKey"],
            "targetId": target["id"],
        }
        definition: dict[str, object] = {
            "name": "Relations",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "link",
                        "kind": "relate",
                        "label": "Link",
                        "config": {
                            **base,
                            **(
                                {}
                                if automatic_version
                                else {"expectedVersion": source["version"]}
                            ),
                        },
                    },
                    {
                        "id": "unlink",
                        "kind": "unrelate",
                        "label": "Unlink",
                        "config": {
                            **base,
                            **(
                                {}
                                if automatic_version
                                else {"expectedVersion": {"$ref": "steps.link.version"}}
                            ),
                        },
                    },
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "End",
                        "config": {"result": {"$ref": "steps.unlink.changed"}},
                    },
                ],
                "edges": [
                    {"source": "start", "target": "link"},
                    {"source": "link", "target": "unlink"},
                    {"source": "unlink", "target": "end"},
                ],
            },
        }
        administration = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        await administration.save(
            case.admin_id, workflow_id, 0, "Relations", definition
        )
        await administration.publish(case.admin_id, workflow_id, 1)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(case.admin_id, workflow_id, "relations", {})
        await finish(await harness.container.get(WorkerHost))
        result = await service.get(case.admin_id, run.id)
        assert result["status"] == "succeeded"
        assert result["result"] is True

    run_http_scenario(scenario)
