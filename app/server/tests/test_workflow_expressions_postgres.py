"""Typed mappings keep frozen event values and execute through real workflow owners."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human_models import HumanSpec
from mp_crm.orm.workflows.tables import human_tasks
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.execution_support import OBJECT, document, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_published_expression_semantics_stay_pinned_to_the_run_version() -> None:
    def definition(source: str | dict[str, object]) -> dict[str, object]:
        return {
            "name": "Versioned calculation",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "End",
                        "config": {"result": {"$expr": source}},
                    },
                ],
                "edges": [{"source": "start", "target": "end"}],
            },
        }

    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        runs = await harness.container.get(WorkflowExecutions)
        workflow = uuid4()
        await admin.save(
            actor.id, workflow, 0, "Versioned calculation", definition("null + 8")
        )
        legacy = await admin.publish(actor.id, workflow, 1)
        old_run = await runs.invoke(actor.id, workflow, "legacy-calculation", {})

        revision = legacy["revision"]
        assert isinstance(revision, int)
        await admin.save(
            actor.id,
            workflow,
            revision,
            "Versioned calculation",
            definition({"source": "{{ null + 8 }}", "version": 2}),
        )
        await admin.publish(actor.id, workflow, revision + 1)
        new_run = await runs.invoke(actor.id, workflow, "versioned-calculation", {})
        replay = await runs.invoke(actor.id, workflow, "legacy-calculation", {})
        assert replay.id == old_run.id
        assert new_run.version_id != old_run.version_id
        await finish(harness.container)

        before = await runs.get(actor.id, old_run.id)
        after = await runs.get(actor.id, new_run.id)
        expected = 8
        assert before["status"] == after["status"] == "succeeded"
        assert before["result"] is None
        assert after["result"] == expected

    run_identity_scenario(scenario)


async def prepare_fields(harness: IdentityHarness) -> None:
    source = document()
    source["fields"] = {
        "name": {"type": "short_text", "required": True},
        "quantity": {"type": "integer", "defaultValue": 1},
        "amount": {"type": "currency", "config": {"precision": 2, "currency": "RUB"}},
        "reviewer": {"type": "relation"},
        "watchers": {"type": "relation_many"},
    }
    source["relations"] = {
        "watchers": {
            "kind": "many_to_many",
            "sourceField": "watchers",
            "target": "User",
        },
        "reviewer": {
            "kind": "many_to_one",
            "sourceField": "reviewer",
            "target": "User",
        },
    }
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(connection, [parse_definition(source)])


def approval(
    assignee: dict[str, object], title: dict[str, object]
) -> dict[str, object]:
    return {
        "id": "human",
        "kind": "approval",
        "label": "Approve",
        "config": {"title": title, "assigneeId": assignee},
    }


async def assert_waiting(
    harness: IdentityHarness, actor: UUID, workflow: UUID, assignee: UUID, title: str
) -> None:
    executions = await harness.container.get(WorkflowExecutions)
    runs = await executions.page(actor, workflow)
    assert len(runs) == 1
    assert runs[0]["status"] == "waiting"
    async with harness.database.engine.connect() as connection:
        task = (
            (
                await connection.execute(
                    select(human_tasks).where(
                        human_tasks.c.run_id == UUID(str(runs[0]["id"]))
                    )
                )
            )
            .mappings()
            .one()
        )
    assert task["assignee_id"] == assignee
    spec = HumanSpec.model_validate_json(task["spec_json"])
    assert spec.title == title


def test_event_expression_and_assignee_use_originating_snapshot_after_later_edit() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        await prepare_fields(harness)
        accounts = await harness.container.get(IAccountRepository)
        uow = await harness.container.get(IUnitOfWork)
        reviewer = await uow.execute(
            lambda: accounts.create(
                email="reviewer@example.com",
                display_name="Reviewer",
                password_hash=uuid4().hex,
                administrator=False,
                actor_id=actor.id,
            )
        )
        service = await harness.container.get(WorkflowAdministration)
        workflow = uuid4()
        await service.save(
            actor.id,
            workflow,
            0,
            "Frozen event",
            {
                "name": "Frozen event",
                "trigger": {"kind": "create", "object_key": OBJECT},
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        approval(
                            {"$expr": "trigger.reviewer"},
                            {
                                "$template": "Согласовать {{ trigger.name }}: "
                                "{{ trigger.amount + 100 }} / "
                                "{{ trigger.reviewer.email }}"
                            },
                        ),
                        {"id": "end", "kind": "end", "label": "End"},
                    ],
                    "edges": [
                        {"source": "start", "target": "human"},
                        {"source": "human", "target": "end"},
                    ],
                },
            },
        )
        await service.publish(actor.id, workflow, 1)
        authorization = await harness.container.get(RecordAuthorization)
        decision = await uow.execute(lambda: authorization.resolve(actor.id, OBJECT))
        commands = await harness.container.get(AuthorizedRecordCommands)
        with actor_context(actor.id):
            record = await commands.create(
                actor.id,
                OBJECT,
                RecordCreate(
                    decision.model_revision,
                    {
                        "name": "Исходное",
                        "amount": "150.25",
                        "reviewer": str(reviewer.id),
                    },
                ),
            )
            await commands.update(
                actor.id,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version,
                    record.model_revision,
                    {
                        "name": "Изменённое",
                        "amount": "999.00",
                        "reviewer": str(actor.id),
                    },
                ),
            )
        await finish(harness.container)
        await assert_waiting(
            harness,
            actor.id,
            workflow,
            reviewer.id,
            "Согласовать Исходное: 250.25 / reviewer@example.com",
        )

    run_identity_scenario(scenario)


def test_created_relation_result_and_exact_expression_are_reused_by_human_step() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        await prepare_fields(harness)
        service = await harness.container.get(WorkflowAdministration)
        workflow = uuid4()
        await service.save(
            actor.id,
            workflow,
            0,
            "Typed output",
            {
                "name": "Typed output",
                "trigger": {"kind": "action"},
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {
                            "id": "created-record",
                            "kind": "create",
                            "label": "Create",
                            "config": {
                                "objectKey": OBJECT,
                                "values": {
                                    "name": "Created",
                                    "quantity": {"$expr": "40 + 2"},
                                    "amount": {"$expr": "100 + 0.25"},
                                    "reviewer": str(actor.id),
                                    "watchers": [str(actor.id)],
                                },
                            },
                        },
                        approval(
                            {"$expr": "ref('steps.created-record.values.reviewer')"},
                            {
                                "$template": (
                                    "{{ ref('steps.created-record.values.quantity') }}"
                                    " / {{ ref('steps.created-record.values.amount') }}"
                                    " / {{ ref("
                                    "'steps.created-record.values.reviewer.id') }}"
                                    " / {{ length(ref("
                                    "'steps.created-record.values.watchers.email')) }}"
                                )
                            },
                        ),
                        {"id": "end", "kind": "end", "label": "End"},
                    ],
                    "edges": [
                        {"source": "start", "target": "created-record"},
                        {"source": "created-record", "target": "human"},
                        {"source": "human", "target": "end"},
                    ],
                },
            },
        )
        await service.publish(actor.id, workflow, 1)
        executions = await harness.container.get(WorkflowExecutions)
        await executions.invoke(actor.id, workflow, "typed-output", {})
        await finish(harness.container)
        await assert_waiting(
            harness, actor.id, workflow, actor.id, f"42 / 100.25 / {actor.id} / 1"
        )

    run_identity_scenario(scenario)
