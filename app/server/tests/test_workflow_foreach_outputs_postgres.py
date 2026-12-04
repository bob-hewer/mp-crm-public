"""Terminal foreach effects commit and retain each iteration's actual output."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.record_effects import WorkflowRecordEffects
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_value
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.host import WorkerHost
from tests.execution_support import next_job
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from uuid import UUID

    from pydantic import JsonValue

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
CONTACT = "WorkflowContact"


async def seed_contacts(
    harness: IdentityHarness, names: tuple[str, ...]
) -> tuple[UUID, tuple[RecordResult, ...]]:
    actor = await harness.bootstrap()
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection,
            [
                parse_definition(
                    {
                        "formatVersion": 2,
                        "key": CONTACT,
                        "titleField": "name",
                        "persistence": "physical",
                        "fields": {
                            "name": {"type": "short_text", "required": True},
                            "firstName": {"type": "short_text"},
                        },
                    }
                )
            ],
        )
    uow = await harness.container.get(IUnitOfWork)
    authorization = await harness.container.get(RecordAuthorization)
    decision = await uow.execute(lambda: authorization.resolve(actor.id, CONTACT))
    commands = await harness.container.get(AuthorizedRecordCommands)
    contacts = tuple(
        [
            await commands.create(
                actor.id,
                CONTACT,
                RecordCreate(
                    decision.model_revision, {"name": name, "firstName": name}
                ),
            )
            for name in names
        ]
    )
    return actor.id, contacts


def definition() -> dict[str, object]:
    return {
        "name": "Update each contact",
        "trigger": {"kind": "action"},
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "read-contacts",
                    "kind": "read",
                    "label": "Read contacts",
                    "config": {
                        "objectKey": CONTACT,
                        "sortField": "name",
                        "sortDirection": "asc",
                    },
                },
                {
                    "id": "each",
                    "kind": "foreach",
                    "label": "Each contact",
                    "config": {"items": {"$ref": "steps.read-contacts.items"}},
                    "body": {
                        "nodes": [
                            {"id": "body-start", "kind": "trigger", "label": "Start"},
                            {
                                "id": "read-contact",
                                "kind": "read",
                                "label": "Read contact",
                                "config": {
                                    "objectKey": CONTACT,
                                    "recordId": {"$ref": "item.id"},
                                },
                            },
                            {
                                "id": "update-contact",
                                "kind": "update",
                                "label": "Update contact",
                                "config": {
                                    "objectKey": CONTACT,
                                    "recordId": {
                                        "$expr": 'ref("steps.read-contact.id")'
                                    },
                                    "values": {
                                        "firstName": {
                                            "$expr": (
                                                'ref("steps.read-contact.values.'
                                                'firstName") + " Тест"'
                                            )
                                        }
                                    },
                                },
                            },
                        ],
                        # Update deliberately has no outgoing edge or End node.
                        "edges": [
                            {"source": "body-start", "target": "read-contact"},
                            {"source": "read-contact", "target": "update-contact"},
                        ],
                    },
                },
                {
                    "id": "end",
                    "kind": "end",
                    "label": "End",
                    "config": {"result": {"$ref": "steps.each"}},
                },
            ],
            "edges": [
                {"source": "start", "target": "read-contacts"},
                {"source": "read-contacts", "target": "each"},
                {"source": "each", "target": "end"},
            ],
        },
    }


@pytest.mark.parametrize("contact_count", [1, 2])
def test_terminal_update_commits_every_contact_and_records_each_output(
    contact_count: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        names = ("Ada", "Grace")[:contact_count]
        actor, contacts = await seed_contacts(harness, names)
        administration = await harness.container.get(WorkflowAdministration)
        workflow = uuid4()
        await administration.save(
            actor, workflow, 0, "Update each contact", definition()
        )
        await administration.publish(actor, workflow, 1)
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(actor, workflow, "terminal-update", {})
        await finish(harness.container)
        result = await executions.get(actor, run.id)
        assert result["status"] == "succeeded"
        history = result["steps"]
        assert is_object_array(history)
        assert len({step["jobId"] for step in history if is_string_object(step)}) == 1
        updates = [
            step
            for step in history
            if is_string_object(step) and step["nodeId"] == "update-contact"
        ]
        assert len(updates) == contact_count
        outputs = result["result"]
        assert is_object_array(outputs)
        assert len(outputs) == contact_count
        reader = await harness.container.get(RecordReader)
        for index, (contact, name, step, output) in enumerate(
            zip(contacts, names, updates, outputs, strict=True)
        ):
            assert step["status"] == "succeeded"
            assert step["iteration"] == [
                {"nodeId": "each", "index": 0},
                {"nodeId": "update-contact", "index": index},
            ]
            assert is_string_object(output)
            assert step["output"] == output
            assert output["id"] == str(contact.id)
            values = output["values"]
            assert is_string_object(values)
            assert values["firstName"] == name + " Тест"
            stored = await reader.get(CONTACT, contact.id)
            assert stored.values["firstName"] == name + " Тест"
            assert stored.version == contact.version + 1 == output["version"]

    run_identity_scenario(scenario)


def test_second_update_error_rolls_back_first_iteration(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, contacts = await seed_contacts(harness, ("Ada", "Grace"))
        admin = await harness.container.get(WorkflowAdministration)
        workflow = uuid4()
        await admin.save(actor, workflow, 0, "Atomic updates", definition())
        await admin.publish(actor, workflow, 1)
        executions = await harness.container.get(WorkflowExecutions)
        await executions.invoke(actor, workflow, "rollback", {})
        original = WorkflowRecordEffects.execute
        writes: list[str] = []

        async def fail_second(
            self: WorkflowRecordEffects,
            actor_id: UUID,
            kind: str,
            arguments: dict[str, JsonValue],
            *,
            single_record: bool = False,
        ) -> JsonValue:
            if kind == "update":
                writes.append(str(arguments["recordId"]))
                if len(writes) == len(contacts):
                    fail_value("Injected second-row rejection")
            return await original(
                self, actor_id, kind, arguments, single_record=single_record
            )

        monkeypatch.setattr(WorkflowRecordEffects, "execute", fail_second)
        worker = await harness.container.get(WorkerHost)
        await next_job(worker.once)
        assert writes == [str(contact.id) for contact in contacts]
        reader = await harness.container.get(RecordReader)
        for contact in contacts:
            stored = await reader.get(CONTACT, contact.id)
            assert stored.version == contact.version
            assert stored.values["firstName"] == contact.values["firstName"]

    run_identity_scenario(scenario)
