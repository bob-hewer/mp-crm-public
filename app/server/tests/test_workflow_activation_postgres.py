"""Activation is live admission state, independent from immutable graphs and drafts."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.workflows.action_invocations import ActionRequest, WorkflowActions
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.core.workflows.webhooks import WebhookRequest, WorkflowWebhooks
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.execution.tables import audit, jobs
from mp_crm.orm.workflows.prepared import PreparedWorkflowCatalogue
from mp_crm.orm.workflows.prepared_codec import decode, encode
from mp_crm.orm.workflows.tables import versions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError, VersionConflictError
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, document, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_authority_postgres import capability_author
from tests.test_workflow_runtime_postgres import definition, finish
from tests.test_workflow_subscription_selector_postgres import (
    published_definition,
)
from tests.test_workflow_timers_postgres import definition as timer_definition
from tests.test_workflow_webhook_http import definition as webhook_definition

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def _revision(row: dict[str, object]) -> int:
    revision = row["revision"]
    assert isinstance(revision, int)
    return revision


def test_activation_preserves_invalid_draft_versions_and_accepted_runs() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        runtime = await harness.container.get(WorkflowExecutions)
        identity = uuid4()
        saved = await admin.save(actor.id, identity, 0, "Activation", definition())
        assert saved["active"] is False
        with pytest.raises(VersionConflictError, match="Publish"):
            await admin.set_active(actor.id, identity, _revision(saved), active=True)
        published = await admin.publish(actor.id, identity, _revision(saved))
        assert published["active"] is True
        accepted = await runtime.invoke(
            actor.id, identity, "accepted", {"name": "Before"}
        )
        invalid: dict[str, object] = {"name": "Unfinished", "graph": {"nodes": []}}
        saved = await admin.save(
            actor.id, identity, _revision(published), "Unfinished", invalid
        )
        async with harness.database.engine.connect() as connection:
            original = (await connection.execute(select(versions))).all()
        disabled = await admin.set_active(
            actor.id, identity, _revision(saved), active=False
        )
        assert disabled["draft"] == invalid
        assert disabled["publishedVersionId"] == published["publishedVersionId"]
        assert disabled["active"] is False
        assert (
            await admin.set_active(
                actor.id, identity, _revision(disabled), active=False
            )
            == disabled
        )
        with pytest.raises(VersionConflictError):
            await admin.set_active(actor.id, identity, _revision(saved), active=True)
        with pytest.raises(ValueValidationError, match="inactive"):
            await runtime.invoke(actor.id, identity, "blocked", {"name": "After"})
        await finish(await harness.container.get(WorkerHost))
        assert (await runtime.get(actor.id, accepted.id))["status"] == "succeeded"
        enabled = await admin.set_active(
            actor.id, identity, _revision(disabled), active=True
        )
        assert enabled["draft"] == invalid
        assert enabled["active"] is True
        async with harness.database.engine.connect() as connection:
            assert (await connection.execute(select(versions))).all() == original
        # Later draft publication must keep a deliberately paused workflow inactive.
        disabled = await admin.set_active(
            actor.id, identity, _revision(enabled), active=False
        )
        saved = await admin.save(
            actor.id, identity, _revision(disabled), "Revised", definition()
        )
        revised = await admin.publish(actor.id, identity, _revision(saved))
        assert revised["active"] is False
        assert revised["publishedVersionId"] != published["publishedVersionId"]

    run_identity_scenario(scenario)


def test_activation_reuses_legacy_version_and_refreshes_catalogue() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        identity = uuid4()
        source = Definition.model_validate(definition())
        source = source.model_copy(
            update={
                "trigger": source.trigger.model_copy(
                    update={"config": {"enabled": False}}
                )
            }
        )
        await admin.save(
            actor.id, identity, 0, "Legacy disabled", source.model_dump(mode="json")
        )
        published = await admin.publish(actor.id, identity, 1)
        assert published["active"] is False
        owner = PreparedWorkflowCatalogue()
        await owner.warm(harness.database.engine)
        before, _, _ = owner.export()
        async with harness.database.engine.connect() as connection:
            revision_before = await read_revisions(connection)
        enabled = await admin.set_active(
            actor.id, identity, _revision(published), active=True
        )
        await owner.warm(harness.database.engine)
        restored = decode(encode(owner))
        after, items, _ = restored.export()
        assert before != after
        assert len(items) == 1
        assert items[0].enabled is True
        assert items[0].activation_generation == 1
        assert items[0].definition.trigger.config["enabled"] is False
        assert str(items[0].id) == published["publishedVersionId"]
        runtime = await harness.container.get(WorkflowExecutions)
        run = await runtime.invoke(
            actor.id, identity, "legacy-enabled", {"name": "Enabled"}
        )
        await finish(await harness.container.get(WorkerHost))
        assert (await runtime.get(actor.id, run.id))["status"] == "succeeded"
        assert enabled["publishedVersionId"] == published["publishedVersionId"]
        async with harness.database.engine.connect() as connection:
            assert (await read_revisions(connection))["workflow"] == revision_before[
                "workflow"
            ] + 1
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(audit)
                    .where(audit.c.event_type == "workflow.activation_changed")
                )
                == 1
            )

    run_identity_scenario(scenario)


def test_activation_removes_and_restores_record_actions() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        actions = await harness.container.get(WorkflowActions)
        identity = uuid4()
        source = published_definition(OBJECT, "action")
        source = source.model_copy(
            update={
                "trigger": source.trigger.model_copy(
                    update={
                        "config": {
                            "action": {
                                "key": "process",
                                "label": "Process",
                                "object_key": OBJECT,
                                "scope": "record",
                            }
                        }
                    }
                )
            }
        )
        await admin.save(
            actor.id, identity, 0, "Action", source.model_dump(mode="json")
        )
        published = await admin.publish(actor.id, identity, 1)
        assert len(await actions.list(actor.id, OBJECT, "record")) == 1
        disabled = await admin.set_active(
            actor.id, identity, _revision(published), active=False
        )
        assert await actions.list(actor.id, OBJECT, "record") == ()
        with pytest.raises(ValueValidationError):
            await actions.invoke(
                actor.id,
                identity,
                ActionRequest(OBJECT, (record.id,), "blocked", "record"),
            )
        await admin.set_active(actor.id, identity, _revision(disabled), active=True)
        assert len(await actions.list(actor.id, OBJECT, "record")) == 1
        run = await actions.invoke(
            actor.id, identity, ActionRequest(OBJECT, (record.id,), "enabled", "record")
        )
        assert str(run.version_id) == published["publishedVersionId"]

    run_identity_scenario(scenario)


def test_activation_stops_new_events_but_keeps_previously_accepted_events() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        identity = uuid4()
        source = published_definition(OBJECT).model_dump(mode="json")
        await admin.save(actor.id, identity, 0, "Events", source)
        published = await admin.publish(actor.id, identity, 1)
        commands = await harness.container.get(AuthorizedRecordCommands)
        with actor_context(actor.id):
            record = await commands.update(
                actor.id,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version, record.model_revision, {"name": "Accepted"}
                ),
            )
        disabled = await admin.set_active(
            actor.id, identity, _revision(published), active=False
        )
        with actor_context(actor.id):
            record = await commands.update(
                actor.id,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version, record.model_revision, {"name": "Not accepted"}
                ),
            )
        await finish(await harness.container.get(WorkerHost))
        runtime = await harness.container.get(WorkflowExecutions)
        assert len(await runtime.page(actor.id, identity)) == 1
        await admin.set_active(actor.id, identity, _revision(disabled), active=True)
        with actor_context(actor.id):
            await commands.update(
                actor.id,
                OBJECT,
                record.id,
                RecordPatch(
                    record.version, record.model_revision, {"name": "Accepted again"}
                ),
            )
        await finish(await harness.container.get(WorkerHost))
        expected_runs = 2
        assert len(await runtime.page(actor.id, identity)) == expected_runs

    run_identity_scenario(scenario)


def test_other_admin_can_toggle_webhook_without_changing_publisher() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin_actor, _ = await setup(harness)
        author, _ = await capability_author(harness, admin_actor.id)
        admin = await harness.container.get(WorkflowAdministration)
        identity = uuid4()
        token = "activation-token-" * 3
        await admin.save(
            author.id, identity, 0, "Webhook", webhook_definition(author.id, token)
        )
        published = await admin.publish(author.id, identity, 1)
        disabled = await admin.set_active(
            admin_actor.id, identity, _revision(published), active=False
        )
        runtime = await harness.container.get(WorkflowWebhooks)
        with pytest.raises(AccessDeniedError):
            await runtime.invoke(identity, WebhookRequest(token, "blocked", {}))
        await admin.set_active(
            admin_actor.id, identity, _revision(disabled), active=True
        )
        run = await runtime.invoke(identity, WebhookRequest(token, "accepted", {}))
        assert run.actor_id == author.id
        assert str(run.version_id) == published["publishedVersionId"]
        repository = await harness.container.get(IWorkflowExecutionRepository)
        uow = await harness.container.get(IUnitOfWork)
        assert (
            await uow.execute(
                lambda: repository.publication_actor(identity, run.version_id)
            )
            == author.id
        )
        await finish(await harness.container.get(WorkerHost))
        assert (
            await (await harness.container.get(WorkflowExecutions)).get(
                admin_actor.id, run.id
            )
        )["status"] == "succeeded"

    run_identity_scenario(scenario)


def test_paused_timer_does_not_start_and_resumes_without_republishing() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        identity = uuid4()
        settings: dict[str, object] = {
            "actorId": str(actor.id),
            "startAt": (datetime.now(UTC) - timedelta(seconds=1)).isoformat(),
            "intervalSeconds": 60,
        }
        await admin.save(
            actor.id, identity, 0, "Timer", timer_definition("schedule", settings)
        )
        published = await admin.publish(actor.id, identity, 1)
        disabled = await admin.set_active(
            actor.id, identity, _revision(published), active=False
        )
        worker = await harness.container.get(WorkerHost)
        await finish(worker)
        runtime = await harness.container.get(WorkflowExecutions)
        assert await runtime.page(actor.id, identity) == ()
        enabled = await admin.set_active(
            actor.id, identity, _revision(disabled), active=True
        )
        assert enabled["publishedVersionId"] == published["publishedVersionId"]
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs)
                .where(jobs.c.handler == "workflow.timer", jobs.c.status == "queued")
                .values(run_at=func.clock_timestamp())
            )
        await finish(worker)
        runs = await runtime.page(actor.id, identity)
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"
        assert runs[0]["versionId"] == published["publishedVersionId"]
        # A later publication uses the existing activation generation too.
        saved = await admin.save(
            actor.id,
            identity,
            _revision(enabled),
            "Timer revised",
            timer_definition("schedule", settings),
        )
        revised = await admin.publish(actor.id, identity, _revision(saved))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs)
                .where(jobs.c.handler == "workflow.timer", jobs.c.status == "queued")
                .values(run_at=func.clock_timestamp())
            )
        await finish(worker)
        runs = await runtime.page(actor.id, identity)
        assert {run["versionId"] for run in runs} == {
            published["publishedVersionId"],
            revised["publishedVersionId"],
        }

    run_identity_scenario(scenario)


def test_field_date_reactivation_keeps_one_scan_chain() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        source = document()
        source["fields"] = {
            "name": {"type": "short_text", "required": True},
            "quantity": {"type": "integer"},
            "dueAt": {"type": "datetime"},
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(source)])
        admin = await harness.container.get(WorkflowAdministration)
        identity = uuid4()
        await admin.save(
            actor.id,
            identity,
            0,
            "Field timer",
            timer_definition(
                "field_date", {"actorId": str(actor.id), "fieldKey": "dueAt"}
            ),
        )
        state = await admin.publish(actor.id, identity, 1)
        published = state["publishedVersionId"]
        worker = await harness.container.get(WorkerHost)
        await finish(worker)
        # Resume before the existing polling delivery has fired. Both the old
        # queued delivery and the new initial scan become runnable together.
        for _ in range(3):
            state = await admin.set_active(
                actor.id, identity, _revision(state), active=False
            )
            state = await admin.set_active(
                actor.id, identity, _revision(state), active=True
            )
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    update(jobs)
                    .where(
                        jobs.c.handler == "workflow.timer", jobs.c.status == "queued"
                    )
                    .values(run_at=func.clock_timestamp())
                )
            await finish(worker)
            async with harness.database.engine.connect() as connection:
                pending = (
                    (
                        await connection.execute(
                            select(jobs.c.payload_json).where(
                                jobs.c.handler == "workflow.timer",
                                jobs.c.status == "queued",
                            )
                        )
                    )
                    .scalars()
                    .all()
                )
            assert (
                len(
                    [
                        payload
                        for payload in pending
                        if json_object(payload)["kind"] == "scan"
                    ]
                )
                == 1
            )
            assert state["publishedVersionId"] == published

    run_identity_scenario(scenario)


def test_schedule_reactivation_does_not_replay_accepted_occurrence() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        identity = uuid4()
        await admin.save(
            actor.id,
            identity,
            0,
            "Once",
            timer_definition(
                "schedule",
                {
                    "actorId": str(actor.id),
                    "startAt": (datetime.now(UTC) - timedelta(seconds=1)).isoformat(),
                },
            ),
        )
        state = await admin.publish(actor.id, identity, 1)
        worker = await harness.container.get(WorkerHost)
        await finish(worker)
        runtime = await harness.container.get(WorkflowExecutions)
        original = await runtime.page(actor.id, identity)
        assert len(original) == 1
        state = await admin.set_active(
            actor.id, identity, _revision(state), active=False
        )
        await admin.set_active(actor.id, identity, _revision(state), active=True)
        await finish(worker)
        assert await runtime.page(actor.id, identity) == original

    run_identity_scenario(scenario)
