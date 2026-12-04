"""Published workflows consume and reuse both polymorphic endpoint value shapes."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.access.models import RecordQuery
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.action_invocations import ActionRequest, WorkflowActions
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.definition import Definition, Edge, Graph, Node
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.i_repository import IWorkflowRepository
from tests.test_identity_postgres import run_identity_scenario
from tests.test_polymorphic_relation_runtime import mapping, runtime_documents
from tests.test_polymorphic_runtime_postgres import publish_runtime, typed
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
COPIED_AMOUNT = 3


def test_published_workflow_loops_inverse_ids_and_reuses_both_relation_values() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await publish_runtime(harness, runtime_documents(many=True))
        contact = await case.create("PolyContact", name="Contact")
        item = await case.create(
            "PolyItem", name="Original", amount=3, link=[typed(contact)]
        )
        graph = Graph(
            nodes=(
                Node(id="start", kind="trigger", label="Start"),
                Node(
                    id="loop",
                    kind="foreach",
                    label="Read inverse records",
                    config={"items": {"$ref": "input.record.values.services"}},
                    body=Graph(
                        nodes=(
                            Node(id="body", kind="trigger", label="Body"),
                            Node(
                                id="read",
                                kind="read",
                                label="Read item",
                                config={
                                    "objectKey": "PolyItem",
                                    "recordId": {"$ref": "item"},
                                },
                            ),
                            Node(
                                id="copy",
                                kind="create",
                                label="Reuse forward value",
                                config={
                                    "objectKey": "PolyItem",
                                    "values": {
                                        "name": "Copy",
                                        "amount": {"$ref": "steps.read.values.amount"},
                                        "link": {"$ref": "steps.read.values.link"},
                                    },
                                },
                            ),
                        ),
                        edges=(
                            Edge(source="body", target="read"),
                            Edge(source="read", target="copy"),
                        ),
                    ),
                ),
                Node(
                    id="order",
                    kind="create",
                    label="Reuse inverse value",
                    config={
                        "objectKey": "PolyOrder",
                        "values": {
                            "name": "Workflow order",
                            "items": {"$ref": "input.record.values.services"},
                        },
                    },
                ),
                Node(
                    id="end",
                    kind="end",
                    label="Result",
                    config={"result": {"$ref": "steps.order.values.items"}},
                ),
            ),
            edges=(
                Edge(source="start", target="loop"),
                Edge(source="loop", target="order"),
                Edge(source="order", target="end"),
            ),
        )
        administration = await harness.container.get(WorkflowAdministration)
        action_id, workflow_id = uuid4(), uuid4()
        await administration.save_action(
            case.actor,
            action_id,
            0,
            Action(
                key="copy_poly",
                label="Copy linked items",
                object_key="PolyContact",
                scope="record",
            ),
        )
        await administration.save(
            case.actor,
            workflow_id,
            0,
            "Use both endpoints",
            {
                "name": "Use both endpoints",
                "trigger": {
                    "kind": "action",
                    "object_key": "PolyContact",
                    "config": {"actionId": str(action_id)},
                },
                "graph": graph.model_dump(mode="json"),
            },
        )
        await administration.publish(case.actor, workflow_id, 1)
        actions = await harness.container.get(WorkflowActions)
        run = await actions.invoke(
            case.actor,
            workflow_id,
            ActionRequest("PolyContact", (contact.id,), "poly-values", "record"),
        )
        await finish(harness.container)
        executions = await harness.container.get(WorkflowExecutions)
        result = await executions.get(case.actor, run.id)
        assert result["status"] == "succeeded", result
        assert result["result"] == [str(item.id)]
        queries = await harness.container.get(AuthorizedRecordQueries)
        copies = await queries.page(
            case.actor,
            "PolyItem",
            RecordQuery(filters=[{"field": "name", "op": "eq", "value": "Copy"}]),
        )
        assert copies.total == 1
        assert copies.items[0].values["amount"] == COPIED_AMOUNT
        assert await case.value(copies.items[0], "link") == [typed(contact)]
        inverse = await case.value(contact, "services")
        assert isinstance(inverse, list)
        assert set(cast("list[str]", inverse)) == {
            str(item.id),
            str(copies.items[0].id),
        }

    run_identity_scenario(scenario, timeout=90)


def test_inverse_publication_keeps_valid_workflows_and_existing_drift() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await publish_runtime(harness)
        administration = await harness.container.get(WorkflowAdministration)
        action_id, workflow_id = uuid4(), uuid4()
        await administration.save_action(
            case.actor,
            action_id,
            0,
            Action(
                key="create_contact",
                label="Create contact",
                object_key="PolyContact",
                scope="object",
            ),
        )
        definition = Definition.model_validate(
            {
                "name": "Existing contact workflow",
                "trigger": {
                    "kind": "action",
                    "object_key": "PolyContact",
                    "config": {"actionId": str(action_id)},
                },
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {
                            "id": "create",
                            "kind": "create",
                            "label": "Create",
                            "config": {
                                "objectKey": "PolyContact",
                                "values": {"name": "From existing workflow"},
                            },
                        },
                        {
                            "id": "end",
                            "kind": "end",
                            "label": "Result",
                            "config": {"result": {"$ref": "steps.create.id"}},
                        },
                    ],
                    "edges": [
                        {"source": "start", "target": "create"},
                        {"source": "create", "target": "end"},
                    ],
                },
            }
        )
        await administration.save(
            case.actor,
            workflow_id,
            0,
            definition.name,
            definition.model_dump(mode="json"),
        )
        await administration.publish(case.actor, workflow_id, 1)
        before = await administration.get(case.actor, workflow_id)
        legacy = definition.model_copy(deep=True)
        legacy.graph.nodes[1].config["values"] = {}
        historical = uuid4()
        await administration.save(
            case.actor,
            historical,
            0,
            definition.name,
            definition.model_dump(mode="json"),
        )
        # Insert the immutable version as an old publisher would have recorded it.
        # Its saved draft is present in the authored source checkpoint.
        repository = await harness.container.get(IWorkflowRepository)
        uow = await harness.container.get(IUnitOfWork)
        await uow.execute(
            lambda: repository.publish(
                historical, 1, legacy.model_dump_json(), legacy.checksum()
            )
        )

        configuration = await harness.container.get(ConfigurationAdministration)
        bundle = mapping((await configuration.export(case.actor))["bundle"])
        cast("list[object]", bundle["entities"]).append(
            {
                "formatVersion": 2,
                "key": "PolyExtra",
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text"},
                    "parent": {"type": "relation"},
                },
                "relations": {
                    "parent": {
                        "kind": "polymorphic_to_one",
                        "sourceField": "parent",
                        "allowedTargets": ["PolyContact"],
                    }
                },
            }
        )
        preview = await configuration.preview(case.actor, bundle)
        await configuration.publish(
            case.actor,
            bundle,
            expected_revision=str(preview["baseRevision"]),
            expected_source_digest=str(preview["sourceDigest"]),
        )
        after = await administration.get(case.actor, workflow_id)
        assert after["publishedVersionId"] == before["publishedVersionId"]
        actions = await harness.container.get(WorkflowActions)
        run = await actions.invoke(
            case.actor,
            workflow_id,
            ActionRequest("PolyContact", (), "after-inverse", "object"),
        )
        await finish(harness.container)
        result = await (await harness.container.get(WorkflowExecutions)).get(
            case.actor, run.id
        )
        assert result["status"] == "succeeded", result
        assert isinstance(result["result"], str)

    run_identity_scenario(scenario, timeout=90)
