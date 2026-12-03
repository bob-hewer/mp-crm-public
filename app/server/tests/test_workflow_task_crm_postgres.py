"""A workflow creates a CRM task and links it through the ordinary relate node."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.host import WorkerHost
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_context_postgres import context_entity
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_create_task_then_relate_to_trigger_crm_record() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        key = "WorkflowCrm"
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection, [parse_definition(context_entity(key, enabled=True))]
            )
        enabled = await client.post(
            f"/api/pipelines/{key}/activate", json={}, headers=case.admin_headers
        )
        assert enabled.is_success, enabled.text
        workflow = uuid4()
        name = "Task linked to CRM trigger"
        definition: dict[str, object] = {
            "name": name,
            "trigger": {"kind": "create", "object_key": key},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "create_task",
                        "kind": "create",
                        "label": "Create task",
                        "config": {
                            "objectKey": "Task",
                            "crmObject": key,
                            "values": {
                                "name": {"$template": "Follow up: {{ trigger.name }}"}
                            },
                        },
                    },
                    {
                        "id": "link_task",
                        "kind": "relate",
                        "label": "Link task",
                        "config": {
                            "objectKey": "Task",
                            "sourceObject": "Task",
                            "relationKey": "contexts",
                            "reverse": False,
                            "recordId": {"$ref": "steps.create_task.id"},
                            "targetObject": key,
                            "targetId": {"$ref": "trigger.id"},
                            "operation": "link",
                        },
                    },
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "End",
                        "config": {"result": {"$ref": "steps.create_task.id"}},
                    },
                ],
                "edges": [
                    {"source": "start", "target": "create_task"},
                    {"source": "create_task", "target": "link_task"},
                    {"source": "link_task", "target": "end"},
                ],
            },
        }
        administration = await harness.container.get(WorkflowAdministration)
        await administration.save(case.admin_id, workflow, 0, name, definition)
        await administration.publish(case.admin_id, workflow, 1)
        records = TaskTestRecords(client, case.admin_headers)
        source = await records.create(key, name="Customer meeting")
        await finish(await harness.container.get(WorkerHost))
        executions = await harness.container.get(WorkflowExecutions)
        [run] = await executions.page(case.admin_id, workflow)
        result = await executions.get(case.admin_id, UUID(str(run["id"])))
        assert result["status"] == "succeeded", result
        task_id = str(result["result"])
        task = await records.get("Task", task_id)
        values = cast("dict[str, object]", task["values"])
        assert values["name"] == "Follow up: Customer meeting"
        uow = await harness.container.get(IUnitOfWork)
        relations = await harness.container.get(AuthorizedRelations)
        assert await uow.execute(
            lambda: relations.field_value(
                case.admin_id, "Task", UUID(task_id), "contexts"
            ),
            read=True,
        ) == [{"objectKey": key, "recordId": source}]
        location = await client.get(
            f"/api/records/Task/{task_id}/list-location", headers=case.admin_headers
        )
        assert location.is_success, location.text
        assert location.json()["kind"] == "crm"
        assert location.json()["crmObject"] == key
        root = await client.get(
            f"/api/task-planning/contexts/{key}/{source}/root",
            headers=case.admin_headers,
        )
        assert root.is_success, root.text
        assert root.json()["active"]
        assert (
            await uow.execute(
                lambda: relations.field_value(
                    case.admin_id, "Task", UUID(task_id), "parent"
                ),
                read=True,
            )
            == root.json()["taskId"]
        )

    run_http_scenario(scenario)
