"""Publication rehearsal and schema drift against real disposable PostgreSQL."""

from __future__ import annotations

from itertools import pairwise
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import MetaData, Table, inspect, select

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.publication import WorkflowPublication
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.execution.tables import attempts
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.http_transport import WorkflowHttpTransport
from tests.execution_support import OBJECT, document, next_job, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy import Connection

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def workflow(*nodes: dict[str, object]) -> dict[str, object]:
    chain = [{"id": "start", "kind": "trigger", "label": "Start"}, *nodes]
    return {
        "name": "Rehearsal",
        "trigger": {"kind": "action"},
        "graph": {
            "nodes": chain,
            "edges": [
                {"source": first["id"], "target": second["id"]}
                for first, second in pairwise(chain)
            ],
        },
    }


def test_restored_record_outputs_keep_typed_references_and_execute() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        await (await harness.container.get(RecordWriter)).delete(
            OBJECT, record.id, record.version, actor_id=actor.id
        )
        source = workflow(
            {
                "id": "restored",
                "kind": "restore",
                "label": "Restore",
                "config": {"objectKey": OBJECT, "recordId": str(record.id)},
            },
            {
                "id": "updated",
                "kind": "update",
                "label": "Update restored",
                "config": {
                    "objectKey": OBJECT,
                    "recordId": {"$ref": "steps.restored.id"},
                    "values": {"name": {"$ref": "steps.restored.values.name"}},
                },
            },
            {
                "id": "end",
                "kind": "end",
                "label": "Done",
                "config": {"result": {"$ref": "steps.updated.id"}},
            },
        )
        identity = await save(harness, actor.id, source)
        await (await harness.container.get(WorkflowAdministration)).publish(
            actor.id, identity, 1
        )
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(actor.id, identity, "restore-and-use-output", {})
        await finish(harness.container)
        history = await executions.get(actor.id, run.id)
        assert history["status"] == "succeeded"
        assert history["result"] == str(record.id)
        current = await (await harness.container.get(RecordReader)).get(
            OBJECT, record.id
        )
        assert current.deleted_at is None
        assert current.values["name"] == record.values["name"]

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    ("kind", "value", "threshold"),
    [
        ("decimal", "12500.75", 10000),
        ("date", "2026-10-19", "2026-10-18"),
        ("datetime", "2026-10-19T12:00:00+03:00", "2026-10-19T08:00:00Z"),
    ],
)
def test_published_typed_condition_executes_through_worker(
    kind: str, value: str, threshold: str | int
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        definition = document()
        definition["fields"] = {
            "name": {"type": "short_text", "required": True},
            "quantity": {"type": "integer", "defaultValue": 1},
            "amount": {"type": kind},
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(definition)])
        source: dict[str, object] = {
            "name": "Typed condition",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    create({"name": "Condition record", "amount": value}),
                    {
                        "id": "check",
                        "kind": "condition",
                        "label": "Compare",
                        "config": {
                            "left": {"$ref": "steps.create.values.amount"},
                            "operator": "gt",
                            "right": threshold,
                        },
                    },
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "Done",
                        "config": {"result": {"$ref": "steps.check"}},
                    },
                ],
                "edges": [
                    {"source": "start", "target": "create"},
                    {"source": "create", "target": "check"},
                    {"source": "check", "target": "end", "port": "true"},
                    {"source": "check", "target": "end", "port": "false"},
                ],
            },
        }
        identity = await save(harness, actor.id, source)
        await (await harness.container.get(WorkflowAdministration)).publish(
            actor.id, identity, 1
        )
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(actor.id, identity, "typed-condition", {})
        await finish(harness.container)
        history = await executions.get(actor.id, run.id)
        assert history["status"] == "succeeded"
        assert history["result"] is True

    run_identity_scenario(scenario)


def create(values: dict[str, object] | None = None) -> dict[str, object]:
    return {
        "id": "create",
        "kind": "create",
        "label": "Create record",
        "config": {"objectKey": OBJECT, "values": values or {"name": "Created"}},
    }


async def required_quantity(harness: IdentityHarness) -> None:
    source = {
        **document(),
        "fields": {
            "name": {"type": "short_text", "required": True},
            "quantity": {"type": "integer", "required": True},
        },
    }
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(connection, [parse_definition(source)])


async def legacy_required_quantity(harness: IdentityHarness) -> None:
    """Emulate restored/out-of-band drift that bypassed the safe publisher."""
    applier = await harness.container.get(SchemaApplier)
    with patch.object(applier, "_candidate_validation", None):
        await required_quantity(harness)


def snapshot(connection: Connection) -> dict[str, list[str]]:
    return {
        name: sorted(
            repr(tuple(row))
            for row in connection.execute(
                select(Table(name, MetaData(), autoload_with=connection))
            )
        )
        for name in inspect(connection).get_table_names()
    }


async def save(harness: IdentityHarness, actor: UUID, draft: dict[str, object]) -> UUID:
    identity = uuid4()
    admin = await harness.container.get(WorkflowAdministration)
    await admin.save(actor, identity, 0, "Rehearsal", draft)
    return identity


def test_draft_is_saved_but_publication_reports_all_current_node_errors() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        await required_quantity(harness)
        draft = workflow(
            create(),
            {
                "id": "request",
                "kind": "http",
                "label": "Send request",
                "config": {"url": "https://unconfigured.test/hook"},
            },
            {
                "id": "update",
                "kind": "update",
                "label": "Update record",
                "config": {"objectKey": OBJECT, "values": {"quantity": "wrong"}},
            },
        )
        identity = await save(harness, actor.id, draft)
        async with harness.database.engine.connect() as connection:
            before = await connection.run_sync(snapshot)
        with (
            patch.object(RecordWriter, "create", side_effect=AssertionError("write")),
            patch.object(
                WorkflowHttpTransport, "send", side_effect=AssertionError("send")
            ),
            pytest.raises(ValueValidationError) as failure,
        ):
            await (await harness.container.get(WorkflowAdministration)).publish(
                actor.id, identity, 1
            )
        message = str(failure.value)
        assert "Required field 'quantity' is missing" in message
        assert "HTTP destination origin" in message
        assert "require a recordId" in message
        assert "quantity" in message
        assert "integer" in message
        assert all(
            label in message
            for label in ("Create record", "Send request", "Update record")
        )
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(snapshot) == before
        stored = await (await harness.container.get(WorkflowAdministration)).get(
            actor.id, identity
        )
        assert stored["revision"] == 1
        assert stored["publishedVersionId"] is None
        assert stored["draft"] == draft

    run_identity_scenario(scenario)


def test_rehearsal_checks_both_branches_and_an_empty_foreach_body() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        await required_quantity(harness)
        body = workflow(create())["graph"]
        draft = workflow()
        draft["graph"] = {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "condition",
                    "kind": "condition",
                    "label": "Branch",
                    "config": {"left": 1, "right": 1, "operator": "equals"},
                },
                {
                    "id": "loop",
                    "kind": "foreach",
                    "label": "Loop",
                    "config": {"items": []},
                    "body": body,
                },
                {**create(), "id": "otherwise", "label": "Other branch"},
            ],
            "edges": [
                {"source": "start", "target": "condition"},
                {"source": "condition", "target": "loop", "port": "true"},
                {"source": "condition", "target": "otherwise", "port": "false"},
            ],
        }
        identity = await save(harness, actor.id, draft)
        with pytest.raises(ValueValidationError) as failure:
            await (await harness.container.get(WorkflowAdministration)).publish(
                actor.id, identity, 1
            )
        assert '"Create record" [create]' in str(failure.value)
        assert '"Other branch" [otherwise]' in str(failure.value)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("symbolic", [False, True])
def test_valid_inputs_are_rehearsed_without_any_effects(*, symbolic: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        await required_quantity(harness)
        draft = workflow(
            create(
                {"name": {"$ref": "input.name"}, "quantity": {"$ref": "input.quantity"}}
                if symbolic
                else {"name": "Draft preview", "quantity": 2}
            ),
            {
                "id": "request",
                "kind": "http",
                "label": "Request",
                "config": {
                    "url": {"$ref": "input.url"},
                    "method": "POST",
                    "body": {"$ref": "steps.create"},
                },
            },
            {
                "id": "form",
                "kind": "form",
                "label": "Ask user",
                "config": {
                    "title": "Question",
                    "fields": [{"key": "answer", "label": "Answer", "kind": "integer"}],
                },
            },
        )
        publication = await harness.container.get(WorkflowPublication)
        uow = await harness.container.get(IUnitOfWork)
        async with harness.database.engine.connect() as connection:
            before = await connection.run_sync(snapshot)
        with (
            patch.object(RecordWriter, "create", side_effect=AssertionError("write")),
            patch.object(
                WorkflowHttpTransport, "send", side_effect=AssertionError("send")
            ),
        ):
            await uow.execute(lambda: publication.resolve(actor.id, draft), read=True)
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(snapshot) == before

    run_identity_scenario(scenario)


def test_metadata_change_cannot_break_an_enabled_published_workflow() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        identity = await save(harness, actor.id, workflow(create()))
        await (await harness.container.get(WorkflowAdministration)).publish(
            actor.id, identity, 1
        )
        async with harness.database.engine.connect() as connection:
            before = await connection.run_sync(snapshot)
        with pytest.raises(
            ValueValidationError, match="Required field 'quantity' is missing"
        ):
            await required_quantity(harness)
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(snapshot) == before
        assert (
            await (await harness.container.get(WorkflowExecutions)).page(
                actor.id, identity
            )
            == ()
        )

    run_identity_scenario(scenario)


def test_legacy_schema_drift_is_reported_before_a_manual_run_is_enqueued() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        identity = await save(harness, actor.id, workflow(create()))
        await (await harness.container.get(WorkflowAdministration)).publish(
            actor.id, identity, 1
        )
        await legacy_required_quantity(harness)
        executions = await harness.container.get(WorkflowExecutions)
        with pytest.raises(
            ValueValidationError, match="Required field 'quantity' is missing"
        ):
            await executions.invoke(actor.id, identity, "schema-drift", {})
        assert await executions.page(actor.id, identity) == ()

    run_identity_scenario(scenario)


def test_inactive_literal_human_assignee_is_rejected_without_creating_a_task() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        identity = await save(
            harness,
            actor.id,
            workflow(
                {
                    "id": "approval",
                    "kind": "approval",
                    "label": "Approve",
                    "config": {"title": "Approve", "assigneeId": str(uuid4())},
                }
            ),
        )
        async with harness.database.engine.connect() as connection:
            before = await connection.run_sync(snapshot)
        with pytest.raises(ValueValidationError, match="active assignee"):
            await (await harness.container.get(WorkflowAdministration)).publish(
                actor.id, identity, 1
            )
        async with harness.database.engine.connect() as connection:
            assert await connection.run_sync(snapshot) == before

    run_identity_scenario(scenario)


def test_queued_run_keeps_contextual_failure_after_rollback_and_can_retry() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        identity = await save(harness, actor.id, workflow(create()))
        await (await harness.container.get(WorkflowAdministration)).publish(
            actor.id, identity, 1
        )
        executions = await harness.container.get(WorkflowExecutions)
        run = await executions.invoke(actor.id, identity, "queued-before-drift", {})
        await legacy_required_quantity(harness)
        worker = await harness.container.get(WorkerHost)
        assert (await next_job(worker.once)).status == "succeeded"
        failed = await next_job(worker.once)
        assert failed.status == "failed"
        history = await executions.get(actor.id, run.id)
        assert history["status"] == "failed"
        assert await (await harness.container.get(RecordReader)).count(OBJECT) == 1
        jobs = await harness.container.get(JobAdministration)
        assert failed.job_id is not None
        attempt = (await jobs.attempts(actor.id, failed.job_id))[0]
        assert attempt["failureCode"] == "validation_failed"
        assert '"Create record" [create]' in str(attempt["failureMessage"])
        assert "Required field 'quantity' is missing" in str(attempt["failureMessage"])
        assert isinstance(history["steps"], list)
        assert history["steps"][-1]["failureMessage"] == attempt["failureMessage"]
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document())])
        revision = history["revision"]
        assert isinstance(revision, int)
        await executions.control(actor.id, run.id, revision, retry=True)
        await finish(harness.container)
        assert (await executions.get(actor.id, run.id))["status"] == "succeeded"
        assert (await jobs.attempts(actor.id, failed.job_id))[0] == attempt

    run_identity_scenario(scenario)


def test_schema_reinstall_preserves_existing_job_diagnostics() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        identity = await save(harness, actor.id, workflow())
        await (await harness.container.get(WorkflowAdministration)).publish(
            actor.id, identity, 1
        )
        await (await harness.container.get(WorkflowExecutions)).invoke(
            actor.id, identity, "retained-attempt", {}
        )
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "succeeded"
        async with harness.database.engine.begin() as connection:
            before = (await connection.execute(select(attempts))).mappings().one()
            assert await ExecutionSchema.install(connection) is False
            assert await ExecutionSchema.install(connection) is False
            after = (await connection.execute(select(attempts))).mappings().one()
            assert dict(after) == dict(before)
            assert after["failure_message"] is None

    run_identity_scenario(scenario)
