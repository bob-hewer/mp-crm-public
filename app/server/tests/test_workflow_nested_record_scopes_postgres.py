from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.records.errors import ValueValidationError
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_calls_postgres import graph
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_form_rows_and_contacts_keep_distinct_scopes_through_a_call() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, first = await setup(harness)
        admin = actor.id
        commands = await harness.container.get(AuthorizedRecordCommands)
        second = await commands.create(
            admin, OBJECT, RecordCreate(first.model_revision, {"name": "Second"})
        )
        publish = await harness.container.get(WorkflowAdministration)
        runs = await harness.container.get(WorkflowExecutions)
        tasks = await harness.container.get(WorkflowHumanTasks)
        worker = await harness.container.get(WorkerHost)
        child, parent = uuid4(), uuid4()
        await publish.save(
            admin,
            child,
            0,
            "Lookup",
            {
                "name": "Lookup",
                "trigger": {
                    "kind": "subworkflow",
                    "config": {
                        "inputs": [
                            {"name": "contact", "kind": "record", "objectKey": OBJECT}
                        ]
                    },
                },
                "graph": graph(
                    {
                        "kind": "read",
                        "id": "read",
                        "label": "Contact",
                        "config": {
                            "objectKey": OBJECT,
                            "recordId": {"$ref": "input.contact.id"},
                        },
                    }
                ),
            },
        )
        await publish.publish(admin, child, 1)
        form: dict[str, object] = {
            "id": "form",
            "kind": "form",
            "label": "Form",
            "config": {
                "assigneeId": str(admin),
                "title": "Contacts",
                "delivery": "inline",
                "fields": [
                    {
                        "key": "field_1",
                        "label": "Rows",
                        "kind": "collection",
                        "columns": [
                            {
                                "key": "column_1",
                                "label": "Contacts",
                                "kind": "relation_many",
                                "allowedObjects": [OBJECT],
                            },
                            {
                                "key": "column_2",
                                "label": "Suffix",
                                "kind": "short_text",
                            },
                        ],
                    }
                ],
            },
        }
        update: dict[str, object] = {
            "id": "update",
            "kind": "update",
            "label": "Update name",
            "config": {
                "objectKey": OBJECT,
                "recordId": {"$ref": "item"},
                "values": {
                    "name": {
                        "$expr": "currentRecord.values.name . parent.item.column_2"
                    }
                },
            },
        }
        call: dict[str, object] = {
            "id": "lookup",
            "kind": "call",
            "label": "Lookup",
            "config": {
                "workflowId": str(child),
                "mode": "inputs",
                "inputs": [{"key": "contact", "value": {"$ref": "item"}}],
            },
        }
        inner: dict[str, object] = {
            "id": "contacts",
            "label": "Contacts",
            "kind": "foreach",
            "config": {"items": {"$ref": "item.column_1"}},
            "body": graph(update, call),
        }
        outer: dict[str, object] = {
            "id": "rows",
            "label": "Rows",
            "kind": "foreach",
            "config": {"items": {"$ref": "steps.form.field_1"}},
            "body": graph(inner),
        }
        await publish.save(
            admin,
            parent,
            0,
            "Update contacts",
            {
                "name": "Update contacts",
                "trigger": {"kind": "action"},
                "graph": graph(form, outer),
            },
        )
        await publish.publish(admin, parent, 1)
        run = await runs.invoke(admin, parent, "nested", {})
        await finish(worker)
        (request,) = await tasks.inline_pending(admin)
        await tasks.resolve(
            admin,
            request.id,
            {
                "field_1": [
                    {"column_1": [str(first.id), str(second.id)], "column_2": " A"},
                    {"column_1": [str(second.id)], "column_2": " B"},
                ]
            },
        )
        await finish(worker)
        assert (await runs.get(admin, run.id))["status"] == "succeeded"
        queries = await harness.container.get(AuthorizedRecordQueries)
        assert (await queries.get(admin, OBJECT, first.id)).values[
            "name"
        ] == "Initial A"
        assert (await queries.get(admin, OBJECT, second.id)).values[
            "name"
        ] == "Second A B"
        invalid_id = uuid4()
        bad_inner = {**inner, "config": {"items": {"$ref": "item.column_2"}}}
        await publish.save(
            admin,
            invalid_id,
            0,
            "Invalid loop",
            {
                "name": "Invalid loop",
                "trigger": {"kind": "action"},
                "graph": graph(form, {**outer, "body": graph(bad_inner)}),
            },
        )
        with pytest.raises(ValueValidationError, match="Foreach requires a list"):
            await publish.publish(admin, invalid_id, 1)

    run_identity_scenario(scenario)
