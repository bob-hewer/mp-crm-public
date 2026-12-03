from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import Permission, RecordQuery, TaskWorkspaceQuery
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import (
    RecordCreate,
    RecordPatch,
    RecordVersionChange,
)
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.access.system_roles import SystemRoles
from mp_crm.core.access.task_assignment_views import TaskAssignmentViews
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.core.access.task_distribution import Distribution, TaskDistribution
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.scheduler import WorkflowStepScheduler
from mp_crm.core.workflows.task_records import WorkflowTaskRecords
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError, VersionConflictError
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.task_boards import BoardChange, BoardDraft
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, ExpectedRollbackError, document, setup
from tests.test_access_postgres import current_policy_revision
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from uuid import UUID

    from dishka import AsyncContainer
    from pydantic import JsonValue

    from mp_crm.core.execution.context import ExecutionContext
    from mp_crm.core.workflows.execution_models import WorkflowRun
    from mp_crm.core.workflows.human_models import HumanTask
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def grant_task_workspace(
    harness: IdentityHarness, admin: UUID, member: UUID
) -> UUID:
    roles = await harness.container.get(AccessCatalogue)
    role = await roles.create(admin, "Role", {"name": "Task reviewer"})
    policies = await harness.container.get(RolePolicies)
    await policies.replace(
        admin,
        role.id,
        await current_policy_revision(harness),
        (Permission("Task", "read", "own"), Permission("$admin.tasks", "read", "all")),
    )
    bindings = await harness.container.get(AccessBindings)
    await bindings.set(
        admin,
        BindingChange(
            "user_role",
            member,
            role.id,
            await current_policy_revision(harness),
            enabled=True,
        ),
    )
    return role.id


def human_definition(assignee: UUID, *, form: bool = False) -> dict[str, object]:
    return {
        "name": "Human decision",
        "trigger": {"kind": "action"},
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "human",
                    "kind": "form" if form else "approval",
                    "label": "Decision",
                    "config": {
                        "title": "Check this",
                        "assigneeId": str(assignee),
                        "fields": [{"key": "answer", "label": "Answer"}]
                        if form
                        else [],
                    },
                },
                {
                    "id": "end",
                    "kind": "end",
                    "label": "End",
                    "config": {"result": {"$ref": "steps.human"}},
                },
            ],
            "edges": [
                {"source": "start", "target": "human"},
                {"source": "human", "target": "end"},
            ],
        },
    }


async def prepare(
    harness: IdentityHarness, *, form: bool = False
) -> tuple[UUID, UUID, UUID]:
    admin, _ = await setup(harness)
    common = await (await harness.container.get(SystemRoles)).ensure()
    accounts = await harness.container.get(IAccountRepository)
    uow = await harness.container.get(IUnitOfWork)
    member = await uow.execute(
        lambda: accounts.create(
            email="reviewer@example.com",
            display_name="Reviewer",
            password_hash=uuid4().hex,
            administrator=False,
            actor_id=admin.id,
        )
    )
    bindings = await harness.container.get(AccessBindings)
    membership = await bindings.get(admin.id, "user_role", member.id)
    await bindings.set(
        admin.id,
        BindingChange(
            "user_role", member.id, common.id, membership.revision, enabled=True
        ),
    )
    service = await harness.container.get(WorkflowAdministration)
    workflow_id = uuid4()
    await service.save(
        admin.id, workflow_id, 0, "Human", human_definition(member.id, form=form)
    )
    await service.publish(admin.id, workflow_id, 1)
    return admin.id, member.id, workflow_id


async def exercise_pending_record(
    container: AsyncContainer, actor: UUID, task: HumanTask
) -> None:
    reviewer = task.assignee_id
    queries = await container.get(AuthorizedRecordQueries)
    commands = await container.get(AuthorizedRecordCommands)
    workspace = RecordQuery(task_workspace=TaskWorkspaceQuery())
    row = await queries.get(reviewer, "Task", task.id)
    assert row.values["workflowStatus"] == task.kind
    inbox = await queries.page(reviewer, "Task", workspace)
    assert [item.id for item in inbox.items] == [task.id]
    assert (await queries.page(actor, "Task", workspace)).total == 0
    human = await container.get(WorkflowHumanTasks)
    assert (await human.details(reviewer, row.id))["task"] == task.public()
    with pytest.raises(IdentityAccessDeniedError):
        await human.details(actor, row.id)
    with pytest.raises(ValueValidationError, match="linked workflow"):
        await commands.update(
            actor,
            "Task",
            row.id,
            RecordPatch(row.version, row.model_revision, {"completed": True}),
        )
    with pytest.raises(ValueValidationError, match="waiting workflow"):
        await commands.update(
            actor,
            "Task",
            row.id,
            RecordPatch(row.version, row.model_revision, {"assignee": str(actor)}),
        )
    with pytest.raises(ValueValidationError, match="before deleting"):
        await commands.archive(
            actor, "Task", row.id, RecordVersionChange(row.version, row.model_revision)
        )
    authorization = await container.get(RecordAuthorization)
    uow = await container.get(IUnitOfWork)
    decision = await uow.execute(
        lambda: authorization.resolve(reviewer, "TaskList"), read=True
    )
    task_list = await commands.create(
        reviewer, "TaskList", RecordCreate(decision.model_revision, {"name": "Queue"})
    )
    await commands.update(
        reviewer,
        "Task",
        row.id,
        RecordPatch(row.version, row.model_revision, {"lists": [str(task_list.id)]}),
    )
    assert (await queries.page(reviewer, "Task", workspace)).total == 1


@pytest.mark.parametrize("form", [False, True])
def test_human_resume_survives_restart_and_preserves_actor(*, form: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, reviewer, workflow_id = await prepare(harness, form=form)
        runs = await harness.container.get(WorkflowExecutions)
        run = await runs.invoke(actor, workflow_id, "human", {})
        await finish(await harness.container.get(WorkerHost))
        assert (await runs.get(actor, run.id))["status"] == "waiting"
        restarted = create_container(harness.settings)
        try:
            tasks = await restarted.get(WorkflowHumanTasks)
            pending = await tasks.pending(reviewer)
            assert len(pending) == 1
            assert not await tasks.pending(actor)
            task = pending[0]
            await exercise_pending_record(restarted, actor, task)
            queries = await restarted.get(AuthorizedRecordQueries)
            workspace = RecordQuery(task_workspace=TaskWorkspaceQuery())
            reply: dict[str, JsonValue] = (
                {"answer": "Received"} if form else {"approved": False}
            )
            with pytest.raises(IdentityAccessDeniedError):
                await tasks.resolve(actor, task.id, reply)
            with pytest.raises(ValueValidationError):
                await tasks.resolve(reviewer, task.id, {"unexpected": "injected"})
            assert not (await queries.get(reviewer, "Task", task.id)).values[
                "completed"
            ]
            result, repeated = await asyncio.gather(
                tasks.resolve(reviewer, task.id, reply),
                tasks.resolve(reviewer, task.id, reply),
            )
            assert result.status == "completed"
            assert repeated == result
            done = await queries.get(reviewer, "Task", task.id)
            assert done.values["completed"] is True
            assert done.values["completedAt"] == result.completed_at
            assert done.values["workflowStatus"] == "completed"
            assert [
                item.id
                for item in (await queries.page(reviewer, "Task", workspace)).items
            ] == [task.id]
            views = await restarted.get(TaskAssignmentViews)
            assert await views.seen(
                reviewer,
                task.id,
                RecordVersionChange(done.version, done.model_revision),
            )
            assert (await queries.page(reviewer, "Task", workspace)).total == 0
            assert (await tasks.resolve(reviewer, task.id, reply)).id == result.id
            assert (
                await queries.get(reviewer, "Task", task.id)
            ).version == done.version
            with pytest.raises(VersionConflictError):
                await tasks.resolve(
                    reviewer,
                    task.id,
                    {"answer": "Changed"} if form else {"approved": True},
                )
            await finish(await restarted.get(WorkerHost))
            history = await runs.get(actor, run.id)
            assert history["status"] == "succeeded"
            assert history["actorId"] == str(actor)
            assert history["result"] == result.response
            assert not await tasks.pending(reviewer)
        finally:
            await restarted.close()

    run_identity_scenario(scenario)


def test_human_resolution_rolls_back_with_delivery_and_cancel_closes_task(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, reviewer, workflow_id = await prepare(harness)
        runs = await harness.container.get(WorkflowExecutions)
        tasks = await harness.container.get(WorkflowHumanTasks)
        run = await runs.invoke(actor, workflow_id, "human", {})
        await finish(await harness.container.get(WorkerHost))
        task = (await tasks.pending(reviewer))[0]
        original = WorkflowStepScheduler.enqueue

        async def fail_after_enqueue(
            self: WorkflowStepScheduler, run: WorkflowRun, context: ExecutionContext
        ) -> None:
            await original(self, run, context)
            raise ExpectedRollbackError

        with monkeypatch.context() as patch:
            patch.setattr(WorkflowStepScheduler, "enqueue", fail_after_enqueue)
            with pytest.raises(ExpectedRollbackError):
                await tasks.resolve(reviewer, task.id, {"approved": True})
        assert (await runs.get(actor, run.id))["status"] == "waiting"
        assert (await tasks.pending(reviewer))[0].id == task.id
        queries = await harness.container.get(AuthorizedRecordQueries)
        row = await queries.get(actor, "Task", task.id)
        assert row.values["workflowStatus"] == "approval"
        commands = await harness.container.get(AuthorizedRecordCommands)
        parent = await commands.create(
            actor, "Task", RecordCreate(row.model_revision, {"name": "QA parent"})
        )
        await commands.update(
            actor,
            "Task",
            row.id,
            RecordPatch(
                row.version,
                row.model_revision,
                {
                    "parent": str(parent.id),
                    "dueAt": "2027-03-01T12:00:00Z",
                },
            ),
        )
        assert (await queries.get(actor, "Task", parent.id)).values["dueAt"] is None
        await runs.control(actor, run.id, task.run_revision, retry=False)
        assert not await tasks.pending(reviewer)
        cancelled = await queries.get(actor, "Task", task.id)
        assert cancelled.values["workflowStatus"] == "cancelled"
        assert cancelled.values["completed"] is False
        parent = await queries.get(actor, "Task", parent.id)
        assert parent.values["dueAt"] is None
        await commands.update(
            actor,
            "Task",
            parent.id,
            RecordPatch(parent.version, parent.model_revision, {"completed": True}),
        )
        inbox = await queries.page(
            reviewer, "Task", RecordQuery(task_workspace=TaskWorkspaceQuery())
        )
        assert {item.id for item in inbox.items} == {parent.id, task.id}
        views = await harness.container.get(TaskAssignmentViews)
        assert await views.seen(
            reviewer,
            task.id,
            RecordVersionChange(cancelled.version, cancelled.model_revision),
        )
        after_seen = await queries.page(
            reviewer, "Task", RecordQuery(task_workspace=TaskWorkspaceQuery())
        )
        assert [item.id for item in after_seen.items] == [parent.id]
        with pytest.raises(VersionConflictError):
            await tasks.resolve(reviewer, task.id, {"approved": True})
        assert (await (await harness.container.get(WorkerHost)).once()).status == "idle"

    run_identity_scenario(scenario)


def test_backfill_projects_active_wait_once(monkeypatch: pytest.MonkeyPatch) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, reviewer, workflow_id = await prepare(harness)
        runs = await harness.container.get(WorkflowExecutions)
        tasks = await harness.container.get(WorkflowHumanTasks)
        run = await runs.invoke(actor, workflow_id, "existing-human-wait", {})
        worker = await harness.container.get(WorkerHost)

        async def pre_upgrade(_self: WorkflowTaskRecords, _task: HumanTask) -> None:
            # The old worker did not create an ordinary Task.
            return None

        # Replace the projection for this worker transaction with the old no-op.
        with monkeypatch.context() as patch:
            patch.setattr(WorkflowTaskRecords, "create", pre_upgrade)
            await finish(worker)
        assert (await runs.get(actor, run.id))["status"] == "waiting"
        assert await tasks.pending(reviewer) == ()
        queries = await harness.container.get(AuthorizedRecordQueries)
        inbox = RecordQuery(task_workspace=TaskWorkspaceQuery())
        assert (await queries.page(reviewer, "Task", inbox)).total == 0
        await tasks.backfill()
        await tasks.backfill()
        task = (await tasks.pending(reviewer))[0]
        projected = await queries.page(reviewer, "Task", inbox)
        assert projected.total == 1
        assert projected.items[0].id == task.id

        async def pre_upgrade_finish(
            _self: WorkflowTaskRecords, _task: HumanTask
        ) -> None:
            return None

        with monkeypatch.context() as patch:
            patch.setattr(WorkflowTaskRecords, "finish", pre_upgrade_finish)
            accepted = await tasks.resolve(reviewer, task.id, {"approved": True})
        assert (await queries.get(actor, "Task", task.id)).values[
            "workflowStatus"
        ] == "approval"
        await tasks.backfill()
        completed = await queries.get(actor, "Task", task.id)
        assert completed.values["workflowStatus"] == "completed"
        assert completed.values["completedAt"] == accepted.completed_at

    run_identity_scenario(scenario)


@pytest.mark.parametrize("allowed", [True, False])
def test_approval_relation_answer_checks_current_record_access(
    *, allowed: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, record = await setup(harness)
        accounts = await harness.container.get(IAccountRepository)
        uow = await harness.container.get(IUnitOfWork)
        member = await uow.execute(
            lambda: accounts.create(
                email="relation-review@example.com",
                display_name="Reviewer",
                password_hash=uuid4().hex,
                administrator=False,
                actor_id=admin.id,
            )
        )
        reviewer = admin.id if allowed else member.id
        if not allowed:
            await grant_task_workspace(harness, admin.id, member.id)
        definition: dict[str, object] = {
            "name": "Typed approval",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "human",
                        "kind": "approval",
                        "label": "Review",
                        "config": {
                            "title": "Review",
                            "assigneeId": str(reviewer),
                            "fields": [
                                {
                                    "key": "record",
                                    "label": "Record",
                                    "kind": "relation",
                                    "allowedObjects": [OBJECT],
                                },
                                {
                                    "key": "quantity",
                                    "label": "Quantity",
                                    "kind": "integer",
                                },
                            ],
                        },
                    },
                ],
                "edges": [{"source": "start", "target": "human"}],
            },
        }
        administration = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        await administration.save(
            admin.id, workflow_id, 0, "Typed approval", definition
        )
        await administration.publish(admin.id, workflow_id, 1)
        runs = await harness.container.get(WorkflowExecutions)
        run = await runs.invoke(admin.id, workflow_id, "typed", {})
        worker = await harness.container.get(WorkerHost)
        await finish(worker)
        tasks = await harness.container.get(WorkflowHumanTasks)
        task = (await tasks.pending(reviewer))[0]
        reply: dict[str, JsonValue] = {
            "approved": True,
            "record": str(record.id),
            "quantity": 3,
        }
        if not allowed:
            with pytest.raises(AccessDeniedError):
                await tasks.resolve(reviewer, task.id, reply)
            assert (await runs.get(admin.id, run.id))["status"] == "waiting"
            assert (await tasks.pending(reviewer))[0].status == "pending"
            return
        result = await tasks.resolve(reviewer, task.id, reply)
        assert result.response == {**reply, "comment": ""}
        await finish(worker)
        assert (await runs.get(admin.id, run.id))["status"] == "succeeded"

    run_identity_scenario(scenario)


@pytest.mark.parametrize("cancel", [False, True])
def test_placed_wait_finishes_in_its_board_final_stage(*, cancel: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, reviewer, workflow_id = await prepare(harness)
        container = harness.container
        runs = await container.get(WorkflowExecutions)
        run = await runs.invoke(actor, workflow_id, "human", {})
        await finish(await container.get(WorkerHost))
        tasks = await container.get(WorkflowHumanTasks)
        wait = (await tasks.pending(reviewer))[0]
        queries = await container.get(AuthorizedRecordQueries)
        commands = await container.get(AuthorizedRecordCommands)
        task = await queries.get(actor, "Task", wait.id)
        task_list = await commands.create(
            actor, "TaskList", RecordCreate(task.model_revision, {"name": "Approvals"})
        )
        task = await commands.update(
            actor,
            "Task",
            task.id,
            RecordPatch(
                task.version, task.model_revision, {"lists": [str(task_list.id)]}
            ),
        )
        config = await container.get(TaskBoardSettings)
        board = (
            await config.save(
                actor,
                task_list.id,
                BoardChange(
                    expectedRevision=0,
                    boards=(
                        BoardDraft(
                            id=uuid4(),
                            key="approvals",
                            name="Approvals",
                            allowedTypeIds=("task",),
                        ),
                    ),
                ),
            )
        ).boards[0]
        distribute = await container.get(TaskDistribution)
        result = await distribute.distribute(
            actor,
            task.id,
            Distribution(
                task_list.id,
                board.id,
                None,
                None,
                None,
                task.version,
                task.model_revision,
            ),
        )
        assert result.record is not None
        assert result.record.values["completed"] is False
        if cancel:
            await runs.control(actor, run.id, wait.run_revision, retry=False)
        else:
            await tasks.resolve(reviewer, wait.id, {"approved": True})
        role = "failure" if cancel else "success"
        closed = await queries.get(actor, "Task", wait.id)
        assert closed.values["stageId"] == str(
            next(s.id for s in board.stages if s.role == role)
        )
        assert closed.values["workflowStatus"] == (
            "cancelled" if cancel else "completed"
        )
        assert closed.values["completed"] is True

    run_identity_scenario(scenario)


def test_single_record_approval_shares_one_task_between_crm_and_inbox() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, item = await setup(harness)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [parse_definition({**document(), "ui": {"tasksEnabled": True}})],
            )
        service = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        definition = human_definition(actor.id)
        definition["trigger"] = {"kind": "action", "object_key": OBJECT}
        await service.save(actor.id, workflow_id, 0, "Review record", definition)
        await service.publish(actor.id, workflow_id, 1)
        runs = await harness.container.get(WorkflowExecutions)
        await runs.invoke(
            actor.id,
            workflow_id,
            "review",
            {"objectKey": OBJECT, "recordId": str(item.id)},
        )
        await finish(await harness.container.get(WorkerHost))
        queries = await harness.container.get(AuthorizedRecordQueries)

        async def tasks(workspace: TaskWorkspaceQuery) -> set[UUID]:
            page = await queries.page(
                actor.id, "Task", RecordQuery(task_workspace=workspace)
            )
            return {row.id for row in page.items}

        inbox = await tasks(TaskWorkspaceQuery())
        assert len(inbox) == 1
        assert await tasks(TaskWorkspaceQuery(object_key=OBJECT)) == inbox

    run_identity_scenario(scenario)


def test_inline_collection_form_resumes_without_projecting_a_task() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, member, _ = await prepare(harness)
        service = await harness.container.get(WorkflowAdministration)
        workflow_id = uuid4()
        await service.save(
            admin,
            workflow_id,
            0,
            "Inline songs",
            {
                "name": "Inline songs",
                "trigger": {"kind": "action"},
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {
                            "id": "form",
                            "kind": "form",
                            "label": "Songs",
                            "config": {
                                "title": {"$template": "Songs {{ 1 + 1 }}"},
                                "delivery": "inline",
                                # Older editors persisted the hidden task recipient.
                                "assigneeId": str(member),
                                "fields": [
                                    {
                                        "key": "songs",
                                        "label": "Songs",
                                        "kind": "collection",
                                        "columns": [
                                            {
                                                "key": "name",
                                                "kind": "short_text",
                                                "label": {"$expr": "'Song' . ' title'"},
                                            },
                                            {
                                                "key": "artists",
                                                "kind": "relation_many",
                                                "label": "Artists",
                                                "allowedObjects": [OBJECT],
                                            },
                                        ],
                                    }
                                ],
                            },
                        },
                        {
                            "id": "each",
                            "kind": "foreach",
                            "label": "Songs",
                            "config": {"items": {"$ref": "steps.form.songs"}},
                            "body": {
                                "nodes": [
                                    {
                                        "id": "start",
                                        "kind": "trigger",
                                        "label": "Start",
                                    },
                                    {
                                        "id": "create",
                                        "kind": "create",
                                        "label": "Create",
                                        "config": {
                                            "objectKey": OBJECT,
                                            "values": {"name": {"$ref": "item.name"}},
                                        },
                                    },
                                ],
                                "edges": [{"source": "start", "target": "create"}],
                            },
                        },
                        {
                            "id": "end",
                            "kind": "end",
                            "label": "End",
                            "config": {"result": {"$ref": "steps.form.songs"}},
                        },
                    ],
                    "edges": [
                        {"source": "start", "target": "form"},
                        {"source": "form", "target": "each"},
                        {"source": "each", "target": "end"},
                    ],
                },
            },
        )
        await service.publish(admin, workflow_id, 1)
        runs = await harness.container.get(WorkflowExecutions)
        run = await runs.invoke(admin, workflow_id, "inline", {})
        assert run.status == "waiting"
        replay = await runs.invoke(admin, workflow_id, "inline", {})
        assert replay.id == run.id
        assert replay.version_id == run.version_id
        host = await harness.container.get(WorkerHost)
        tasks = await harness.container.get(WorkflowHumanTasks)
        await tasks.backfill()
        (task,) = await tasks.inline_pending(admin)
        assert not await tasks.pending(admin)
        assert not await tasks.inline_pending(member)
        assert task.spec.title == "Songs 2"
        assert task.spec.fields[0].columns[0].label == "Song title"
        with pytest.raises(IdentityAccessDeniedError):
            await tasks.resolve(member, task.id, {"songs": []})
        with pytest.raises(ValueValidationError):
            await tasks.resolve(admin, task.id, {"songs": [{"name": "Song"}]})
        queries = await harness.container.get(AuthorizedRecordQueries)
        artist = (await queries.page(admin, OBJECT, RecordQuery())).items[0]
        reply: dict[str, JsonValue] = {
            "songs": [{"name": "Song", "artists": [str(artist.id)]}]
        }
        assert (await tasks.resolve(admin, task.id, reply)).response == reply
        await finish(host)
        assert (await runs.get(admin, run.id))["result"] == reply["songs"]
        assert any(
            row.values.get("name") == "Song"
            for row in (await queries.page(admin, OBJECT, RecordQuery())).items
        )
        assert not await tasks.inline_pending(admin)

    run_identity_scenario(scenario)
