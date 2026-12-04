"""Publication and real worker execution preserve authored value contracts."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import event

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.workflows.action_invocations import ActionRequest, WorkflowActions
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.definition import Edge, Graph, Node
from mp_crm.core.workflows.execution_models import WorkflowRun
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.validation_errors import WorkflowValidationError
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import record_table
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, document, next_job, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from uuid import UUID

    from pydantic import JsonValue
    from sqlalchemy.engine import Connection, ExecutionContext

    from mp_crm.core.workflows.actions import ActionScope
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
UPDATED_VERSION = 2


async def save_action_workflow(
    harness: IdentityHarness, actor: UUID, scope: ActionScope, graph: Graph
) -> UUID:
    service = await harness.container.get(WorkflowAdministration)
    action_id, workflow_id = uuid4(), uuid4()
    action = Action(key="inspect", label="Inspect", object_key=OBJECT, scope=scope)
    await service.save_action(actor, action_id, 0, action)
    await service.save(
        actor,
        workflow_id,
        0,
        "Inspect records",
        {
            "name": "Inspect records",
            "trigger": {
                "kind": "action",
                "object_key": OBJECT,
                "config": {"actionId": str(action_id)},
            },
            "graph": graph.model_dump(mode="json"),
        },
    )
    return workflow_id


def read_graph(config: dict[str, JsonValue]) -> Graph:
    return Graph(
        nodes=(
            Node(id="start", kind="trigger", label="Start"),
            Node(id="read", kind="read", label="Read records", config=config),
        ),
        edges=(Edge(source="start", target="read"),),
    )


@pytest.mark.parametrize("tag", ["$ref", "$expr"])
def test_null_single_read_fails_before_reading_any_records(tag: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, first = await setup(harness)
        source = document()
        fields = cast("dict[str, object]", source["fields"])
        fields["parent"] = {"type": "relation"}
        source["relations"] = {
            "parent": {"kind": "many_to_one", "sourceField": "parent", "target": OBJECT}
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(source)])
        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)
        decision = await uow.execute(lambda: authorization.resolve(actor.id, OBJECT))
        commands = await harness.container.get(AuthorizedRecordCommands)
        await commands.create(
            actor.id,
            OBJECT,
            RecordCreate(decision.model_revision, {"name": "Unrelated"}),
        )
        workflow = await save_action_workflow(
            harness,
            actor.id,
            "record",
            read_graph(
                {"objectKey": OBJECT, "recordId": {tag: "input.record.values.parent"}}
            ),
        )
        administration = await harness.container.get(WorkflowAdministration)
        await administration.publish(actor.id, workflow, 1)
        actions = await harness.container.get(WorkflowActions)
        run = await actions.invoke(
            actor.id,
            workflow,
            ActionRequest(OBJECT, (first.id,), "null-read", "record"),
        )
        assert isinstance(run, WorkflowRun)
        record = run.checkpoint.inputs["record"]
        assert isinstance(record, dict)
        values = record["values"]
        assert isinstance(values, dict)
        assert values["parent"] is None
        statements: list[str] = []

        def observe(
            _connection: Connection,
            _cursor: object,
            statement: str,
            _parameters: object,
            _context: ExecutionContext,
            _many: object,
        ) -> None:
            statements.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", observe)
        try:
            worker = await harness.container.get(WorkerHost)
            assert (await next_job(worker.once)).status == "failed"
            assert (await worker.once()).status == "idle"
        finally:
            event.remove(engine, "before_cursor_execute", observe)
        table = record_table(decision.definition).name
        assert not [
            sql for sql in statements if table in sql and sql.startswith("SELECT")
        ]
        executions = await harness.container.get(WorkflowExecutions)
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "failed"
        assert "Single-record read requires a record ID" in str(result)
        assert result["result"] is None

    run_identity_scenario(scenario, timeout=90)


@pytest.mark.parametrize("record_id", [{}, {"recordId": None}])
def test_explicit_list_read_keeps_filters_and_collection_result(
    record_id: dict[str, JsonValue],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, first = await setup(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        await commands.create(
            actor.id, OBJECT, RecordCreate(first.model_revision, {"name": "Unrelated"})
        )
        workflow = await save_action_workflow(
            harness,
            actor.id,
            "object",
            read_graph(
                {
                    "objectKey": OBJECT,
                    **record_id,
                    "filters": [{"field": "name", "op": "eq", "value": "Initial"}],
                }
            ),
        )
        administration = await harness.container.get(WorkflowAdministration)
        await administration.publish(actor.id, workflow, 1)
        actions = await harness.container.get(WorkflowActions)
        run = await actions.invoke(
            actor.id, workflow, ActionRequest(OBJECT, (), "list-read", "object")
        )
        await finish(harness.container)
        executions = await harness.container.get(WorkflowExecutions)
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        output = result["result"]
        assert is_string_object(output)
        assert output["total"] == 1
        items = output["items"]
        assert is_object_array(items)
        assert len(items) == 1
        [item] = items
        assert is_string_object(item)
        assert item["id"] == str(first.id)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("scope", ["object", "selection"])
@pytest.mark.parametrize("tag", ["$ref", "$expr"])
def test_action_id_scope_rejects_unavailable_singular_record_at_publication(
    scope: ActionScope, tag: str
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow = await save_action_workflow(
            harness,
            actor.id,
            scope,
            read_graph({"objectKey": OBJECT, "recordId": {tag: "input.record.id"}}),
        )
        administration = await harness.container.get(WorkflowAdministration)
        with pytest.raises(WorkflowValidationError, match=r"input\.record\.id"):
            await administration.publish(actor.id, workflow, 1)
        draft = await administration.get(actor.id, workflow)
        assert draft["publishedVersionId"] is None

    run_identity_scenario(scenario)


def test_record_action_id_singular_record_executes_successfully() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, first = await setup(harness)
        workflow = await save_action_workflow(
            harness,
            actor.id,
            "record",
            read_graph({"objectKey": OBJECT, "recordId": {"$expr": "input.record.id"}}),
        )
        administration = await harness.container.get(WorkflowAdministration)
        await administration.publish(actor.id, workflow, 1)
        actions = await harness.container.get(WorkflowActions)
        run = await actions.invoke(
            actor.id, workflow, ActionRequest(OBJECT, (first.id,), "read-one", "record")
        )
        await finish(harness.container)
        executions = await harness.container.get(WorkflowExecutions)
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        output = result["result"]
        assert is_string_object(output)
        assert output["id"] == str(first.id)
        assert "items" not in output

    run_identity_scenario(scenario)


@pytest.mark.parametrize("items", ["input.records", "steps.read.items"])
def test_record_loop_preserves_metadata_bindings_after_restart(
    items: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, first = await setup(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        second = await commands.create(
            actor.id, OBJECT, RecordCreate(first.model_revision, {"name": "Second"})
        )
        nodes = [Node(id="start", kind="trigger", label="Start")]
        edges: list[Edge] = []
        scope: ActionScope = "selection"
        selected = (first.id, second.id)
        if items == "steps.read.items":
            nodes.append(
                Node(
                    id="read",
                    kind="read",
                    label="Read records",
                    config={"objectKey": OBJECT},
                )
            )
            edges.append(Edge(source="start", target="read"))
            scope, selected = "object", ()
        edges.append(Edge(source=nodes[-1].id, target="loop"))
        nodes.append(
            Node(
                id="loop",
                kind="foreach",
                label="Update records",
                config={"items": {"$expr": items}},
                body=Graph(
                    nodes=(
                        Node(id="body", kind="trigger", label="Body"),
                        Node(
                            id="review",
                            kind="approval",
                            label="Review item",
                            config={
                                "title": "Review item",
                                "assigneeId": str(actor.id),
                            },
                        ),
                        Node(
                            id="update",
                            kind="update",
                            label="Use item metadata",
                            config={
                                "objectKey": OBJECT,
                                "recordId": {"$expr": "item.id"},
                                "expectedVersion": {"$expr": "item.version"},
                                "values": {
                                    "quantity": {"$expr": "item.version + 1"},
                                    "name": {
                                        "$template": "{{ item.objectKey }} "
                                        "v{{ item.version }} / "
                                        "{{ item.modelRevision }} / "
                                        "{{ item.deletedAt }}"
                                    },
                                },
                            },
                        ),
                    ),
                    edges=(
                        Edge(source="body", target="review"),
                        Edge(source="review", target="update"),
                    ),
                ),
            )
        )
        workflow = await save_action_workflow(
            harness, actor.id, scope, Graph(nodes=tuple(nodes), edges=tuple(edges))
        )
        administration = await harness.container.get(WorkflowAdministration)
        await administration.publish(actor.id, workflow, 1)
        actions = await harness.container.get(WorkflowActions)
        run = await actions.invoke(
            actor.id, workflow, ActionRequest(OBJECT, selected, "loop-records", scope)
        )
        await finish(harness.container)
        executions = await harness.container.get(WorkflowExecutions)
        assert (await executions.get(actor.id, run.id))["status"] == "waiting"
        restarted = create_container(harness.settings)
        try:
            tasks = await restarted.get(WorkflowHumanTasks)
            for _ in (first, second):
                [pending] = await tasks.pending(actor.id)
                await tasks.resolve(actor.id, pending.id, {"approved": True})
                await finish(restarted)
        finally:
            await restarted.close()
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        output = result["result"]
        assert is_object_array(output)
        identities: list[str] = []
        for item in output:
            assert is_string_object(item)
            identity = item["id"]
            assert isinstance(identity, str)
            identities.append(identity)
        assert sorted(identities) == sorted([str(first.id), str(second.id)])
        queries = await harness.container.get(AuthorizedRecordQueries)
        for row in (first, second):
            actual = await queries.get(actor.id, OBJECT, row.id)
            assert actual.values["quantity"] == UPDATED_VERSION
            assert actual.values["name"] == f"{OBJECT} v1 / {row.model_revision} / "
            assert actual.version == UPDATED_VERSION

    run_identity_scenario(scenario, timeout=90)
