"""Actual PostgreSQL policy, audit, optimistic concurrency and rollback evidence."""

from __future__ import annotations

import asyncio
import json
from functools import partial
from http import HTTPStatus
from itertools import pairwise
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, inspect, select, update

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import (
    ExecutionContext,
    actor_context,
    current_context,
    execution_context,
)
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.models import JobRequest
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.event_deliveries import EVENT_HANDLER, pipeline_event_key
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.options.sources import catalogs_from_definitions
from mp_crm.orm.deployment_state import CONTRACTS
from mp_crm.orm.execution.enqueue import enqueue_jobs
from mp_crm.orm.execution.tables import audit, events, jobs
from mp_crm.orm.pipelines import METADATA as PIPELINE_METADATA
from mp_crm.orm.pipelines import configuration
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.errors import PipelineRequirementsError
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import (
    DefinitionError,
    ValueValidationError,
    VersionConflictError,
)
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from mp_crm.workers.host import WorkerHost
from mp_crm.workers.workflow_event import WorkflowEventHandler
from tests.execution_support import next_job, pending_jobs
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_metadata_prototypes_postgres import publish_definitions
from tests.test_pipelines import document
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

    import httpx
    from sqlalchemy.engine import RowMapping

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OBJECT = "PipelineExample"
INITIAL_AND_TRANSITION = 2


async def setup(
    harness: IdentityHarness,
) -> tuple[UUID, PipelineAdministration, PipelineConfiguration]:
    actor = await harness.bootstrap()
    await apply_test_definitions(harness, [document()])
    service = await harness.container.get(PipelineAdministration)
    response = await service.activate(actor.id, OBJECT, None)
    return (
        actor.id,
        service,
        PipelineConfiguration.model_validate(
            {key: value for key, value in response.items() if key != "revision"}
        ),
    )


async def revision(harness: IdentityHarness, actor: UUID) -> str:
    async def operation() -> str:
        return (
            await (await harness.container.get(RecordAuthorization)).resolve(
                actor, OBJECT
            )
        ).model_revision

    return await (await harness.container.get(IUnitOfWork)).execute(
        operation, read=True
    )


def test_transition_requirements_are_atomic_and_all_writer_channels_obey_graph() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        pipeline = config.default
        work = next(stage for stage in pipeline.stages if stage.role == "normal")
        transition = next(
            item for item in pipeline.transitions if item.to_stage_id == work.id
        )
        pipeline = pipeline.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(update={"required_fields": ("amount",)})
                    if stage.id == work.id
                    else stage
                    for stage in pipeline.stages
                ),
                "transitions": tuple(
                    item.model_copy(
                        update={
                            "required_fields": ("reason",),
                            "conditions": [{"field": "amount", "op": "gt", "value": 0}],
                        }
                    )
                    if item.id == transition.id
                    else item
                    for item in pipeline.transitions
                ),
            }
        )
        config = config.model_copy(update={"pipelines": (pipeline,)})
        await service.put(actor, OBJECT, config, 1)
        commands = await harness.container.get(AuthorizedRecordCommands)
        reader = await harness.container.get(RecordReader)
        row = await commands.create(
            actor,
            OBJECT,
            RecordCreate(await revision(harness, actor), {"name": "Deal"}),
        )
        with pytest.raises(PipelineRequirementsError) as captured:
            await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(
                    row.version,
                    row.model_revision,
                    {"status": work.key, "name": "Rejected"},
                ),
            )
        assert set(cast("list[str]", captured.value.details["fields"])) == {
            "amount",
            "reason",
        }
        unchanged = await reader.get(OBJECT, row.id)
        assert unchanged.version == row.version
        assert unchanged.values["name"] == "Deal"
        with actor_context(actor):
            updated = await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(
                    row.version,
                    row.model_revision,
                    {"status": work.key, "amount": 10, "reason": "Ready"},
                ),
            )
        assert updated.values["status"] == work.key
        assert updated.values["stageDuration"] == 0
        state = await service.record(actor, OBJECT, row.id)
        assert len(cast("list[object]", state["history"])) == INITIAL_AND_TRANSITION
        writer = await harness.container.get(RecordWriter)
        with pytest.raises(ValueValidationError, match="not available"):
            await writer.update(
                OBJECT,
                row.id,
                updated.version,
                {"status": pipeline.start.key},
                actor_id=actor,
            )
        with pytest.raises(ValueValidationError, match="read-only after creation"):
            await writer.update(
                OBJECT,
                row.id,
                updated.version,
                {"pipeline": str(uuid4())},
                actor_id=actor,
            )
        with pytest.raises(PipelineRequirementsError):
            await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(updated.version, row.model_revision, {"amount": None}),
            )
        same = await writer.update(
            OBJECT, row.id, updated.version, {"status": work.key}, actor_id=actor
        )
        assert same.version == updated.version
        assert (
            len(
                cast(
                    "list[object]",
                    (await service.record(actor, OBJECT, row.id))["history"],
                )
            )
            == INITIAL_AND_TRANSITION
        )
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(events)
                    .where(
                        events.c.event_type == "pipeline.transition",
                        events.c.record_id == row.id,
                    )
                )
                == INITIAL_AND_TRANSITION
            )

    run_identity_scenario(scenario)


def test_settings_guard_preserves_existing_options_and_rollback_restores_metadata() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        source = document()
        cast("dict[str, object]", source["fields"])["status"] = {
            "type": "enum",
            "config": {"options": [{"key": "old", "label": "Old", "color": "#123456"}]},
        }
        await apply_test_definitions(harness, [source])
        writer = await harness.container.get(RecordWriter)
        old = await writer.create(
            OBJECT, {"name": "Existing", "status": "old"}, actor_id=actor.id
        )
        empty_status = await writer.create(
            OBJECT, {"name": "Empty status"}, actor_id=actor.id
        )
        service = await harness.container.get(PipelineAdministration)
        response = await service.activate(actor.id, OBJECT, "status")
        config = PipelineConfiguration.model_validate(
            {key: value for key, value in response.items() if key != "revision"}
        )
        current = await (await harness.container.get(RecordReader)).get(OBJECT, old.id)
        assert current.values["status"] == "old"
        initialized = await (await harness.container.get(RecordReader)).get(
            OBJECT, empty_status.id
        )
        assert initialized.values["status"] == "old"
        initial_state = await service.record(actor.id, OBJECT, empty_status.id)
        assert (
            cast("list[dict[str, object]]", initial_state["history"])[0]["source"]
            == "activation"
        )
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, OBJECT)
        assert definition.field("status").required
        assert definition.field("status").default == "old"
        malicious = cast("dict[str, object]", json.loads(definition.snapshot))
        cast("dict[str, dict[str, object]]", malicious["fields"])["status"][
            "required"
        ] = False
        applier = await harness.container.get(SchemaApplier)
        candidate = parse_definition(
            malicious, option_catalogs=catalogs_from_definitions((definition,))
        )
        async with harness.database.engine.begin() as connection:
            with pytest.raises(DefinitionError, match="Pipelines settings"):
                await applier.apply_definitions(
                    connection,
                    [candidate],
                )
        with pytest.raises(VersionConflictError):
            await service.put(actor.id, OBJECT, config, 0)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(configuration.c.revision).where(
                        configuration.c.object_key == OBJECT
                    )
                )
                == 1
            )

    run_identity_scenario(scenario)


def test_concurrent_transition_has_one_winner_and_rollback_leaves_no_history() -> None:
    class RollbackError(Exception):
        pass

    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(OBJECT, {"name": "Concurrent"}, actor_id=actor)
        target = next(
            stage for stage in config.default.stages if stage.role == "success"
        )

        async def attempt() -> RecordResult:
            return await writer.update(
                OBJECT, row.id, row.version, {"status": target.key}, actor_id=actor
            )

        results = await asyncio.gather(attempt(), attempt(), return_exceptions=True)
        assert sum(isinstance(item, VersionConflictError) for item in results) == 1
        assert (
            len(
                cast(
                    "list[object]",
                    (await service.record(actor, OBJECT, row.id))["history"],
                )
            )
            == INITIAL_AND_TRANSITION
        )
        other = await writer.create(OBJECT, {"name": "Rollback"}, actor_id=actor)

        async def rollback() -> None:
            await writer.update(
                OBJECT, other.id, other.version, {"status": target.key}, actor_id=actor
            )
            raise RollbackError

        with pytest.raises(RollbackError):
            await (await harness.container.get(IUnitOfWork)).execute(rollback)
        unchanged = await (await harness.container.get(RecordReader)).get(
            OBJECT, other.id
        )
        assert unchanged.version == other.version
        assert unchanged.values["status"] == config.default.start.key
        assert (
            len(
                cast(
                    "list[object]",
                    (await service.record(actor, OBJECT, other.id))["history"],
                )
            )
            == 1
        )

    run_identity_scenario(scenario)


def test_unprivileged_actor_cannot_read_or_configure_pipeline() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, _ = await setup(harness)
        member = await (await harness.container.get(UserAdministration)).create(
            actor,
            email="member@example.com",
            display_name="Member",
            password=password_value(),
        )
        with pytest.raises(AccessDeniedError):
            await service.get(member.id, OBJECT)
        with pytest.raises(IdentityAccessDeniedError):
            await service.activate(member.id, OBJECT, None)
        with pytest.raises(IdentityAccessDeniedError):
            await service.settings(member.id, OBJECT)

    run_identity_scenario(scenario)


def test_relation_input_is_atomic_and_relation_only_unlink_preserves_stage_rules() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, OBJECT
            )
        source = cast("dict[str, object]", json.loads(definition.snapshot))
        cast("dict[str, object]", source["fields"])["client"] = {"type": "relation"}
        cast("dict[str, object]", source["relations"])["client"] = {
            "kind": "many_to_one",
            "sourceField": "client",
            "target": "PipelineClient",
        }
        await publish_definitions(
            harness,
            actor,
            [
                {
                    "formatVersion": 2,
                    "key": "PipelineClient",
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text", "required": True}},
                },
                source,
            ],
        )
        writer = await harness.container.get(RecordWriter)
        client = await writer.create(
            "PipelineClient", {"name": "Client"}, actor_id=actor
        )
        pipeline = config.default
        work = next(stage for stage in pipeline.stages if stage.role == "normal")
        pipeline = pipeline.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(
                        update={
                            "required_fields": ("client",),
                            "conditions": [
                                {
                                    "field": "client",
                                    "op": "eq",
                                    "value": {
                                        "objectKey": "PipelineClient",
                                        "recordId": str(client.id),
                                    },
                                }
                            ],
                        }
                    )
                    if stage.id == work.id
                    else stage
                    for stage in pipeline.stages
                )
            }
        )
        await service.put(
            actor, OBJECT, config.model_copy(update={"pipelines": (pipeline,)}), 1
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        row = await commands.create(
            actor,
            OBJECT,
            RecordCreate(await revision(harness, actor), {"name": "With client"}),
        )
        with pytest.raises(PipelineRequirementsError):
            await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(row.version, row.model_revision, {"status": work.key}),
            )
        updated = await commands.update(
            actor,
            OBJECT,
            row.id,
            RecordPatch(
                row.version,
                row.model_revision,
                {"status": work.key, "client": str(client.id)},
            ),
        )
        with pytest.raises(PipelineRequirementsError):
            await commands.update(
                actor,
                OBJECT,
                row.id,
                RecordPatch(updated.version, row.model_revision, {"client": None}),
            )
        relations = await harness.container.get(AuthorizedRelations)
        with pytest.raises(PipelineRequirementsError):
            await relations.mutate(
                actor,
                RelationRequest(
                    RelationAddress(OBJECT, "client", RecordReference(OBJECT, row.id)),
                    updated.version,
                    updated.model_revision,
                    "set",
                    None,
                ),
            )
        still_valid = await commands.update(
            actor,
            OBJECT,
            row.id,
            RecordPatch(updated.version, row.model_revision, {"name": "Still linked"}),
        )
        assert still_valid.values["name"] == "Still linked"

    run_identity_scenario(scenario)


def test_pipeline_workflow_is_pinned_once_and_rollback_does_not_deliver() -> None:
    class RollbackError(Exception):
        pass

    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        workflow_id = uuid4()
        workflows = await harness.container.get(WorkflowAdministration)
        definition: dict[str, object] = {
            "name": "Stage automation",
            "trigger": {"kind": "pipeline_transition", "object_key": OBJECT},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "End",
                        "config": {"result": {"$ref": "input.event"}},
                    },
                ],
                "edges": [{"source": "start", "target": "end"}],
            },
        }
        await workflows.save(actor, workflow_id, 0, "Stage automation", definition)
        pipeline = config.default
        target = next(stage for stage in pipeline.stages if stage.role == "success")
        pipeline = pipeline.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(update={"workflow_ids": (workflow_id,)})
                    if stage.id == target.id
                    else stage.model_copy(update={"exit_workflow_ids": (workflow_id,)})
                    if stage.id == pipeline.start.id
                    else stage
                    for stage in pipeline.stages
                ),
                "transitions": tuple(
                    item.model_copy(update={"workflow_ids": (workflow_id,)})
                    if item.to_stage_id == target.id
                    else item
                    for item in pipeline.transitions
                ),
            }
        )
        await service.put(
            actor, OBJECT, config.model_copy(update={"pipelines": (pipeline,)}), 1
        )
        writer = await harness.container.get(RecordWriter)
        # A draft can be configured from the column before it is first published.
        draft_row = await writer.create(OBJECT, {"name": "Draft"}, actor_id=actor)
        with actor_context(actor):
            await writer.update(
                OBJECT,
                draft_row.id,
                draft_row.version,
                {"status": target.key},
                actor_id=actor,
            )
        published = await workflows.publish(actor, workflow_id, 1)
        row = await writer.create(OBJECT, {"name": "Workflow"}, actor_id=actor)
        with actor_context(actor):
            correlation = current_context().correlation_id
            updated = await writer.update(
                OBJECT, row.id, row.version, {"status": target.key}, actor_id=actor
            )
            await writer.update(
                OBJECT, row.id, updated.version, {"status": target.key}, actor_id=actor
            )
        await workflows.save(actor, workflow_id, 2, "New publication", definition)
        await workflows.publish(actor, workflow_id, 3)
        rolled_back = await writer.create(OBJECT, {"name": "Rollback"}, actor_id=actor)

        async def rollback() -> None:
            await writer.update(
                OBJECT,
                rolled_back.id,
                rolled_back.version,
                {"status": target.key},
                actor_id=actor,
            )
            raise RollbackError

        with actor_context(actor), pytest.raises(RollbackError):
            await (await harness.container.get(IUnitOfWork)).execute(rollback)
        await finish(harness.container)
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            actor, workflow_id
        )
        assert len(runs) == len({"stage", "stageExit", "transition"})
        assert all(run["status"] == "succeeded" for run in runs)
        assert all(run["versionId"] == published["publishedVersionId"] for run in runs)
        assert {
            cast(
                "dict[str, object]",
                cast("dict[str, object]", run["result"])["pipelineScope"],
            )["kind"]
            for run in runs
        } == {"stage", "stageExit", "transition"}
        result = cast("dict[str, object]", runs[0]["result"])
        assert result["toStageId"] == str(target.id)
        assert result["pipelineId"] == str(pipeline.id)
        await assert_pipeline_event_redelivery(
            harness,
            updated,
            config.model_copy(update={"pipelines": (pipeline,)}),
            correlation,
            str(published["publishedVersionId"]),
        )
        after_replay = await (await harness.container.get(WorkflowExecutions)).page(
            actor, workflow_id
        )
        assert {run["id"] for run in after_replay} == {run["id"] for run in runs}
        before_rename = await service.record(actor, OBJECT, row.id)
        event_ids = await pipeline_event_ids(harness, row.id)
        renamed = pipeline.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(update={"label": "Renamed final stage"})
                    if stage.id == target.id
                    else stage
                    for stage in pipeline.stages
                )
            }
        )
        await service.put(
            actor,
            OBJECT,
            config.model_copy(update={"pipelines": (renamed,)}),
            INITIAL_AND_TRANSITION,
        )
        after_rename = await service.record(actor, OBJECT, row.id)
        assert after_rename["history"] == before_rename["history"]
        assert await pipeline_event_ids(harness, row.id) == event_ids

    run_identity_scenario(scenario)


def test_failed_exit_workflow_does_not_suppress_entry_workflow() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        workflows = await harness.container.get(WorkflowAdministration)
        entry, exit_action = uuid4(), uuid4()
        for workflow in (entry, exit_action):
            nodes: list[dict[str, object]] = [
                {"id": "start", "kind": "trigger", "label": "Start"},
            ]
            if workflow == exit_action:
                # A published action whose target no longer exists at execution time.
                nodes.append(
                    {
                        "id": "edit",
                        "kind": "update",
                        "label": "Edit missing record",
                        "config": {
                            "objectKey": OBJECT,
                            "recordId": str(uuid4()),
                            "expectedVersion": 1,
                            "values": {"name": "Never saved"},
                        },
                    }
                )
            nodes.append({"id": "end", "kind": "end", "label": "End"})
            graph: dict[str, object] = {
                "name": "Stage automation",
                "trigger": {"kind": "pipeline_transition", "object_key": OBJECT},
                "graph": {
                    "nodes": nodes,
                    "edges": [
                        {"source": left["id"], "target": right["id"]}
                        for left, right in pairwise(nodes)
                    ],
                },
            }
            await workflows.save(actor, workflow, 0, "Stage automation", graph)
            await workflows.publish(actor, workflow, 1)
        model = config.default
        target = next(stage for stage in model.stages if stage.role == "success")
        stages = tuple(
            stage.model_copy(update={"workflow_ids": (entry,)})
            if stage.id == target.id
            else stage.model_copy(update={"exit_workflow_ids": (exit_action,)})
            if stage.id == model.start.id
            else stage
            for stage in model.stages
        )
        await service.put(
            actor,
            OBJECT,
            config.model_copy(
                update={
                    "pipelines": (model.model_copy(update={"stages": stages}),),
                }
            ),
            1,
        )
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            OBJECT, {"name": "Independent actions"}, actor_id=actor
        )
        with actor_context(actor):
            await writer.update(
                OBJECT, row.id, row.version, {"status": target.key}, actor_id=actor
            )
        worker = await harness.container.get(WorkerHost)
        handlers = (await harness.container.get(HandlerRegistry)).keys()
        for _ in range(20):
            if (
                await next_job(
                    worker.once,
                    pending_work=lambda: pending_jobs(harness.database, handlers),
                )
            ).status == "idle":
                break
        executions = await harness.container.get(WorkflowExecutions)
        assert [run["status"] for run in await executions.page(actor, exit_action)] == [
            "failed"
        ]
        assert [run["status"] for run in await executions.page(actor, entry)] == [
            "succeeded"
        ]
        assert (await service.record(actor, OBJECT, row.id))["currentStageId"] == str(
            target.id
        )

    run_identity_scenario(scenario)


async def pipeline_event_ids(harness: IdentityHarness, record_id: UUID) -> set[UUID]:
    async with harness.database.engine.connect() as connection:
        return set(
            (
                await connection.execute(
                    select(events.c.id).where(
                        events.c.event_type == "pipeline.transition",
                        events.c.record_id == record_id,
                    )
                )
            ).scalars()
        )


async def assert_pipeline_event_redelivery(
    harness: IdentityHarness,
    record: RecordResult,
    config: PipelineConfiguration,
    correlation: UUID,
    version_id: str,
) -> None:
    async with harness.database.engine.connect() as connection:
        entries = (
            (
                await connection.execute(
                    select(events, audit.c.details_json)
                    .join(audit, events.c.audit_id == audit.c.id)
                    .where(
                        events.c.event_type == "pipeline.transition",
                        events.c.record_id == record.id,
                    )
                )
            )
            .mappings()
            .all()
        )
        deliveries = (
            (
                await connection.execute(
                    select(jobs).where(jobs.c.handler == "workflow.event")
                )
            )
            .mappings()
            .all()
        )
        before_jobs = set((await connection.execute(select(jobs.c.id))).scalars())
    assert len(entries) == INITIAL_AND_TRANSITION
    entry = next(
        item for item in entries if json.loads(item["payload_json"])["fromStageId"]
    )
    payload = json.loads(entry["payload_json"])
    details = json.loads(entry["details_json"])
    context = ExecutionContext.decode(entry["context_json"])
    actor = record.updated_by
    assert actor is not None
    assert context.actor_user_id == actor
    assert context.effective_user_id == actor
    assert context.origin == "api"
    assert context.correlation_id == correlation
    assert payload["pipelineId"] == str(config.default.id)
    assert payload["fromStageId"] == str(config.default.start.id)
    assert payload["toStageId"] == str(
        config.default.stage(str(record.values["status"])).id
    )
    assert details["before"]["values"]["status"] == config.default.start.key
    assert details["after"]["values"]["status"] == record.values["status"]
    state = await (await harness.container.get(PipelineAdministration)).record(
        actor, OBJECT, record.id
    )
    fact = next(
        item
        for item in cast("list[dict[str, object]]", state["history"])
        if item["id"] == payload["historyId"]
    )
    assert fact["source"] == "transition"
    assert fact["actorId"] == str(actor)
    assert fact["transitionId"] == payload["transitionId"]
    assert len(deliveries) == len({"stage", "stageExit", "transition"})
    assert {
        json.loads(item["payload_json"])["event"]["pipelineScope"]["kind"]
        for item in deliveries
    } == {"stage", "stageExit", "transition"}
    await replay_pipeline_deliveries(
        harness, deliveries, payload, correlation, version_id
    )
    async with harness.database.engine.connect() as connection:
        assert (
            set((await connection.execute(select(jobs.c.id))).scalars()) == before_jobs
        )


async def replay_pipeline_deliveries(
    harness: IdentityHarness,
    deliveries: Sequence[RowMapping],
    event: dict[str, object],
    correlation: UUID,
    version_id: str,
) -> None:
    raw = await harness.container.get(SqlAlchemyUnitOfWork)
    uow = await harness.container.get(IUnitOfWork)
    handler = await harness.container.get(WorkflowEventHandler)
    for delivery in deliveries:
        payload = cast("dict[str, object]", json.loads(delivery["payload_json"]))
        context = ExecutionContext.decode(delivery["context_json"])
        assert payload["versionId"] == version_id
        scoped = cast("dict[str, object]", payload["event"])
        assert scoped["eventId"] == event["eventId"]
        scope = cast("dict[str, str]", scoped["pipelineScope"])
        assert context.causation_id == UUID(str(event["eventId"]))
        assert context.correlation_id == correlation
        request = JobRequest(
            EVENT_HANDLER,
            payload,
            context,
            idempotency_key=pipeline_event_key(
                UUID(version_id),
                UUID(str(event["eventId"])),
                scope["kind"],
                scope["id"],
            ),
            namespace="event",
        )
        with execution_context(context):
            replay = await uow.execute(
                lambda selected=request: enqueue_jobs(raw.session, (selected,))
            )
            assert replay[0].job.id == delivery["id"]
            assert not replay[0].created
            await uow.execute(partial(handler.execute, context, payload))


def test_installer_creates_missing_pipeline_tables_without_record_loss() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply_test_definitions(harness, [document()])
        writer = await harness.container.get(RecordWriter)
        original = await writer.create(
            OBJECT, {"name": "Preserved", "amount": 23}, actor_id=actor.id
        )
        await harness.install_runtime()
        async with harness.database.engine.begin() as connection:
            await connection.run_sync(PIPELINE_METADATA.drop_all)
            # Fixture for the installed release preceding this additive owner.
            contracts = (await connection.execute(select(CONTRACTS))).mappings().all()
            for contract in contracts:
                service = cast("dict[str, str]", contract["service_contract"])
                await connection.execute(
                    update(CONTRACTS)
                    .where(CONTRACTS.c.version == contract["version"])
                    .values(
                        service_contract={
                            key: value
                            for key, value in service.items()
                            if key not in PIPELINE_METADATA.tables
                        }
                    )
                )
        await harness.install_runtime()
        async with harness.database.engine.connect() as connection:
            names = await connection.run_sync(
                lambda sync: set(inspect(sync).get_table_names())
            )
        assert set(PIPELINE_METADATA.tables) <= names
        current = await (await harness.container.get(RecordReader)).get(
            OBJECT, original.id
        )
        assert current.version == original.version
        assert current.values == original.values

    run_identity_scenario(scenario)


def test_configuration_export_after_pipeline_rename_can_publish_unrelated_field(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        actor, service, config = await setup(harness)
        renamed = config.default.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(update={"label": "Renamed", "color": "#123abc"})
                    if stage.id == config.default.start.id
                    else stage
                    for stage in config.default.stages
                )
            }
        )
        await service.put(
            actor, OBJECT, config.model_copy(update={"pipelines": (renamed,)}), 1
        )
        administration = await harness.container.get(ConfigurationAdministration)
        exported = await administration.export(actor)
        bundle = cast("dict[str, object]", exported["bundle"])
        entity = next(
            item
            for item in cast("list[dict[str, object]]", bundle["entities"])
            if item["key"] == OBJECT
        )
        fields = cast("dict[str, dict[str, object]]", entity["fields"])
        assert (
            cast("dict[str, object]", fields["status"]["config"])["pipelineRole"]
            == "status"
        )
        fields["notes"] = {"type": "long_text"}
        preview = await administration.preview(actor, bundle)
        await administration.publish(
            actor,
            bundle,
            expected_revision=str(preview["baseRevision"]),
            expected_source_digest=str(preview["sourceDigest"]),
        )
        exported = await administration.export(actor)
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, OBJECT
            )
        options = cast(
            "list[dict[str, object]]", definition.field("status").config["options"]
        )
        assert (
            next(item for item in options if item["key"] == config.default.start.key)[
                "label"
            ]
            == "Renamed"
        )
        assert definition.field("notes").type == "long_text"
        await harness.install_runtime()
        after_restart = await service.get(actor, OBJECT)
        assert after_restart["revision"] == INITIAL_AND_TRANSITION

    run_identity_scenario(scenario)


def test_http_pipeline_setup_and_structured_missing_input_response() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        csrf, actor = await login_client(client)
        await apply_test_definitions(harness, [document()])
        path = f"/api/pipelines/{OBJECT}"
        denied = await client.post(path + "/activate", json={})
        assert denied.status_code == HTTPStatus.FORBIDDEN
        activated = await client.post(
            path + "/activate", json={}, headers={"X-CSRF-Token": csrf}
        )
        assert activated.status_code == HTTPStatus.OK, activated.text
        editable = await client.get(path + "/settings")
        assert editable.status_code == HTTPStatus.OK
        assert editable.json() == activated.json()
        config = PipelineConfiguration.model_validate(
            {key: value for key, value in activated.json().items() if key != "revision"}
        )
        pipeline = config.default
        work = next(stage for stage in pipeline.stages if stage.role == "normal")
        pipeline = pipeline.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(update={"required_fields": ("amount",)})
                    if stage.id == work.id
                    else stage
                    for stage in pipeline.stages
                )
            }
        )
        payload = {
            "expectedRevision": 1,
            **config.model_copy(update={"pipelines": (pipeline,)}).model_dump(
                mode="json", by_alias=True
            ),
        }
        saved = await client.put(path, json=payload, headers={"X-CSRF-Token": csrf})
        assert saved.status_code == HTTPStatus.OK, saved.text
        commands = await harness.container.get(AuthorizedRecordCommands)
        actor_id = UUID(actor.id)
        row = await commands.create(
            actor_id,
            OBJECT,
            RecordCreate(await revision(harness, actor_id), {"name": "HTTP"}),
        )
        request: dict[str, object] = {
            "expectedVersion": row.version,
            "modelRevision": row.model_revision,
            "values": {"status": work.key},
        }
        response = await client.patch(
            f"/api/records/{OBJECT}/{row.id}",
            json=request,
            headers={"X-CSRF-Token": csrf},
        )
        assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
        assert int(response.headers["content-length"]) == len(response.content)
        error = response.json()["error"]
        assert error["code"] == "PIPELINE_REQUIREMENTS"
        assert error["details"]["fields"] == ["amount"]
        request["values"] = {"status": work.key, "amount": 0}
        success = await client.patch(
            f"/api/records/{OBJECT}/{row.id}",
            json=request,
            headers={"X-CSRF-Token": csrf},
        )
        assert success.status_code == HTTPStatus.OK, success.text
        state = await client.get(f"{path}/records/{row.id}")
        assert state.status_code == HTTPStatus.OK
        assert state.json()["currentStageId"] == str(work.id)
        assert state.json()["history"][0]["actorName"] == "Owner"

    run_http_scenario(scenario)


def test_computed_transition_predicates_use_current_draft_inputs() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, service, config = await setup(harness)
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, OBJECT
            )
        source = cast("dict[str, object]", json.loads(definition.snapshot))
        cast("dict[str, object]", source["fields"])["doubled"] = {
            "type": "integer",
            "formula": {"enabled": True, "expression": "amount * 2"},
        }
        await publish_definitions(harness, actor, [source])
        pipeline = config.default
        work = next(stage for stage in pipeline.stages if stage.role == "normal")
        pipeline = pipeline.model_copy(
            update={
                "stages": tuple(
                    stage.model_copy(
                        update={
                            "conditions": [
                                {"field": "doubled", "op": "gt", "value": 10}
                            ]
                        }
                    )
                    if stage.id == work.id
                    else stage
                    for stage in pipeline.stages
                )
            }
        )
        await service.put(
            actor, OBJECT, config.model_copy(update={"pipelines": (pipeline,)}), 1
        )
        writer = await harness.container.get(RecordWriter)
        row = await writer.create(
            OBJECT, {"name": "Computed", "amount": 3}, actor_id=actor
        )
        updated = await writer.update(
            OBJECT,
            row.id,
            row.version,
            {"status": work.key, "amount": 8},
            actor_id=actor,
        )
        assert updated.values["doubled"] == 8 * 2
        other = await writer.create(
            OBJECT, {"name": "Must reject", "amount": 10}, actor_id=actor
        )
        with pytest.raises(PipelineRequirementsError) as captured:
            await writer.update(
                OBJECT,
                other.id,
                other.version,
                {"status": work.key, "amount": 1},
                actor_id=actor,
            )
        assert captured.value.details["fields"] == ["amount"]
        current = await (await harness.container.get(RecordReader)).get(
            OBJECT, other.id
        )
        assert current.values["amount"] == other.values["amount"]
        assert current.values["status"] == config.default.start.key

    run_identity_scenario(scenario)
