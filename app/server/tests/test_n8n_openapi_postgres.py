"""API action discovery uses the same published workflow and actor policy."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest

from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.api_catalogue import WorkflowApiCatalogue
from tests.execution_support import OBJECT, setup
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_api_action_catalogue_uses_published_modes_and_input_cardinality() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        service = await harness.container.get(WorkflowApiCatalogue)
        ids: dict[str, UUID] = {}
        for mode, scope in (
            ("button", "record"),
            ("api", "object"),
            ("button_api", "selection"),
        ):
            workflow_id = uuid4()
            ids[mode] = workflow_id
            draft: dict[str, object] = {
                "name": mode,
                "trigger": {
                    "kind": "action",
                    "object_key": OBJECT,
                    "config": {
                        "action": {
                            "key": mode,
                            "label": mode,
                            "object_key": OBJECT,
                            "mode": mode,
                            "scope": scope,
                        }
                    },
                },
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {"id": "end", "kind": "end", "label": "End"},
                    ],
                    "edges": [{"source": "start", "target": "end"}],
                },
            }
            await admin.save(actor.id, workflow_id, 0, mode, draft)
            await admin.publish(actor.id, workflow_id, 1)
        actions = await service.get(actor.id, (OBJECT,))
        assert {action["id"] for action in actions} == {
            str(ids["api"]),
            str(ids["button_api"]),
        }
        api = next(action for action in actions if action["name"] == "api")
        assert api["path"] == f"/api/workflow-actions/{ids['api']}/invoke"
        schema = cast("dict[str, object]", api["inputSchema"])
        assert schema["required"] == []
        properties = cast("dict[str, dict[str, object]]", schema["properties"])
        assert properties["recordIds"]["maxItems"] == 0
        selection = next(action for action in actions if action["name"] == "button_api")
        assert cast("dict[str, object]", selection["inputSchema"])["required"] == [
            "recordIds"
        ]
        assert await service.get(actor.id, ()) == ()

    run_identity_scenario(scenario)
