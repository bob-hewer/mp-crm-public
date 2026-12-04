"""Field publication is controlled by configuration and current record-field access."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from tests.test_access_postgres import BUSINESS, permission_rules, setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_configuration_http import ROOT
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from pathlib import Path

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
SCORE = 17


def test_cross_workflow_field_read_and_external_publication(tmp_path: Path) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        for key, options in (
            ("workflowScore", {}),
            ("publicScore", {"publishExternal": True}),
        ):
            created = await client.post(
                "/api/workflows/service-fields",
                headers=headers,
                json={"objectKey": BUSINESS, "key": key, "type": "integer", **options},
            )
            assert created.is_success, created.text
        records = TaskTestRecords(client, headers)
        record_id = await records.create(BUSINESS, name="Service field")
        config: dict[str, object] = {"objectKey": BUSINESS, "recordId": record_id}
        await run_step(
            harness,
            case.admin_id,
            "update",
            {**config, "values": {"workflowScore": SCORE, "publicScore": SCORE}},
        )
        read = await run_step(harness, case.admin_id, "read", config)
        assert is_string_object(read)
        assert is_string_object(values := read["values"])
        assert values["workflowScore"] == values["publicScore"] == SCORE
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        identities = await harness.container.get(VirtualIdentities)
        grant = await identities.create(
            case.admin_id,
            display_name="workflow field reader",
            role_ids=(case.role_id,),
        )
        external = {"Authorization": "Bearer " + grant.token}
        url = f"/api/records/{BUSINESS}/{record_id}"
        before = await client.get(
            url, headers=external, params={"publishExternal": "true"}
        )
        assert before.is_success, before.text
        assert "workflowScore" not in str(before.json()["values"])
        bundle = (await client.get(ROOT + "/export", headers=headers)).json()["bundle"]
        entity = next(e for e in bundle["entities"] if e["key"] == BUSINESS)
        entity["fields"]["workflowScore"]["workflowService"]["publishExternal"] = True
        rejected = await client.post(
            ROOT + "/plan", headers=headers, json={"bundle": bundle}
        )
        assert rejected.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert "workflowService.publishExternal" in rejected.json()["error"]["message"]
        after = await client.get(url, headers=external)
        assert after.is_success, after.text
        assert after.json()["values"]["_service"] == {"publicScore": SCORE}
        assert "publicScore" not in after.json()["values"]
        assert "workflowScore" not in str(after.json()["values"])
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "publicScore"),
        )
        denied = await client.get(url, headers=external)
        assert denied.is_success, denied.text
        assert "publicScore" not in str(denied.json()["values"])

    run_http_scenario(scenario)


async def run_step(
    harness: IdentityHarness, actor: UUID, kind: str, config: dict[str, object]
) -> object:
    workflow = uuid4()
    admin = await harness.container.get(WorkflowAdministration)
    runs = await harness.container.get(WorkflowExecutions)
    definition: dict[str, object] = {
        "name": kind,
        "trigger": {"kind": "action"},
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {"id": "record", "kind": kind, "label": "Record", "config": config},
                {
                    "id": "end",
                    "kind": "end",
                    "label": "Result",
                    "config": {"result": {"$ref": "steps.record"}},
                },
            ],
            "edges": [
                {"source": "start", "target": "record"},
                {"source": "record", "target": "end"},
            ],
        },
    }
    await admin.save(actor, workflow, 0, kind, definition)
    await admin.publish(actor, workflow, 1)
    run = await runs.invoke(actor, workflow, kind, {})
    await finish(harness.container)
    return (await runs.get(actor, run.id))["result"]
