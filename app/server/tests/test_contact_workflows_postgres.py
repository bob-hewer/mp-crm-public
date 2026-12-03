"""HiL uses the same inherited contact defaults and canonical values as records."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.configuration.phone_defaults import PhoneDefaults
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.records.errors import ValueValidationError
from mp_crm.workers.host import WorkerHost
from tests.execution_support import setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_human_postgres import human_definition
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_human_reply_inherits_global_country_and_returns_canonical_contacts() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        defaults = await harness.container.get(PhoneDefaults)
        current = await defaults.get(admin.id)
        await defaults.replace(admin.id, current.revision, "RU", "national")
        definition = human_definition(admin.id, form=True)
        nodes = cast(
            "list[dict[str, object]]",
            cast("dict[str, object]", definition["graph"])["nodes"],
        )
        cast("dict[str, object]", nodes[1]["config"])["fields"] = [
            {"key": "phone", "label": "Phone", "kind": "phone"},
            {"key": "email", "label": "Email", "kind": "email"},
        ]
        workflows = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        await workflows.save(admin.id, workflow_id, 0, "Contacts", definition)
        await workflows.publish(admin.id, workflow_id, 1)
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(admin.id, workflow_id, "contacts", {})
        await finish(await harness.container.get(WorkerHost))
        human = await harness.container.get(WorkflowHumanTasks)
        task = (await human.pending(admin.id))[0]
        with pytest.raises(ValueValidationError):
            await human.resolve(
                admin.id, task.id, {"phone": "bad", "email": "a@example.com"}
            )
        result = await human.resolve(
            admin.id, task.id, {"phone": "(987) 654-32-10", "email": "A@EXAMPLE.COM"}
        )
        assert result.response == {"phone": "+79876543210", "email": "A@example.com"}
        await finish(await harness.container.get(WorkerHost))
        history = await executions.get(admin.id, run.id)
        assert history["status"] == "succeeded"
        assert history["result"] == result.response

    run_identity_scenario(scenario, timeout=60)
