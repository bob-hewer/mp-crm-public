"""One candidate guard covers CLI, publication, active pins and safe retirement."""

from __future__ import annotations

import json
from copy import deepcopy
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.validation_errors import WorkflowValidationError
from mp_crm.orm.execution.tables import jobs
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import RecordError
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.host import WorkerHost
from tests.test_identity_postgres import run_identity_scenario
from tests.test_metadata_prototypes_postgres import entity, fields, publish
from tests.test_schema_evolution_postgres import (
    apply_test_definitions,
    business_definition,
)
from tests.test_workflow_runtime_postgres import finish
from tests.test_workflow_subscription_selector_postgres import seed_published

if TYPE_CHECKING:
    from pathlib import Path

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def definition() -> dict[str, object]:
    return {
        "name": "Schema dependency",
        "trigger": {"kind": "action"},
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "create",
                    "kind": "create",
                    "label": "Create",
                    "config": {
                        "objectKey": "SchemaExample",
                        "values": {"name": "Workflow fixture", "quantity": 7},
                    },
                },
                {"id": "end", "kind": "end", "label": "End"},
            ],
            "edges": [
                {"source": "start", "target": "create"},
                {"source": "create", "target": "end"},
            ],
        },
    }


def test_existing_workflow_drift_does_not_block_an_unrelated_metadata_change() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await apply_test_definitions(harness, business_definition())
        drifted = Definition.model_validate(definition())
        effect = next(node for node in drifted.graph.nodes if node.kind == "create")
        effect.config["values"] = {"quantity": 7}
        await seed_published(harness, [drifted])
        registry = await harness.container.get(Registry)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            task = await registry.get(connection, "Task")
            proposed = cast("dict[str, object]", json.loads(task.snapshot))
            fields(proposed)["memo"] = {"type": "short_text"}
            await applier.apply_definitions(connection, [parse_definition(proposed)])
            assert (await registry.get(connection, "Task")).field("memo").key == "memo"

        target = business_definition()
        fields(target)["memo"] = {"type": "short_text"}
        with pytest.raises(WorkflowValidationError, match="Required field 'name'"):
            await apply_test_definitions(harness, target)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("active_run", [False, True])
def test_disabled_current_and_inactive_history_do_not_block_but_active_pins_do(
    *, active_run: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, business_definition())
        workflows = await harness.container.get(WorkflowAdministration)
        identifier = uuid4()
        source = definition()
        await workflows.save(admin.id, identifier, 0, "Schema dependency", source)
        await workflows.publish(admin.id, identifier, 1)
        if active_run:
            await (await harness.container.get(WorkflowExecutions)).invoke(
                admin.id, identifier, "pin", {}
            )
        service = await harness.container.get(ConfigurationAdministration)
        before = await service.export(admin.id)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        fields(entity(candidate, "SchemaExample"))["quantity"]["archived"] = True
        with pytest.raises(RecordError):
            await service.preview(admin.id, candidate)
        disabled = deepcopy(source)
        cast("dict[str, object]", disabled["trigger"])["config"] = {"enabled": False}
        await workflows.save(admin.id, identifier, 2, "Disabled", disabled)
        await workflows.publish(admin.id, identifier, 3)
        if active_run:
            with pytest.raises(RecordError):
                await service.preview(admin.id, candidate)
            await finish(await harness.container.get(WorkerHost))
        assert (await service.preview(admin.id, candidate))["applied"] is False
        await publish(service, admin.id, candidate)
        assert (
            fields(
                entity(
                    cast(
                        "dict[str, object]", (await service.export(admin.id))["bundle"]
                    ),
                    "SchemaExample",
                )
            )["quantity"]["archived"]
            is True
        )

    run_identity_scenario(scenario)


def test_cli_and_http_reject_the_same_published_field_dependency(
    tmp_path: Path,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, business_definition())
        workflows = await harness.container.get(WorkflowAdministration)
        identifier = uuid4()
        await workflows.save(admin.id, identifier, 0, "Schema dependency", definition())
        await workflows.publish(admin.id, identifier, 1)
        candidate = business_definition()
        fields(candidate)["quantity"]["archived"] = True
        path = tmp_path / "SchemaExample.json"
        raw = json.dumps(candidate, indent=2).encode()
        path.write_bytes(raw)
        applier = await harness.container.get(SchemaApplier)
        with pytest.raises(RecordError):
            await applier.preview(tmp_path)
        with pytest.raises(RecordError):
            await applier.apply(tmp_path)
        assert path.read_bytes() == raw
        service = await harness.container.get(ConfigurationAdministration)
        exported = await service.export(admin.id)
        bundle = deepcopy(cast("dict[str, object]", exported["bundle"]))
        fields(entity(bundle, "SchemaExample"))["quantity"]["archived"] = True
        with pytest.raises(RecordError):
            await service.preview(admin.id, bundle)
        assert await service.export(admin.id) == exported

    run_identity_scenario(scenario)


def test_queued_event_version_pin_survives_disabling_current_publication() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, business_definition())
        workflows = await harness.container.get(WorkflowAdministration)
        identifier = uuid4()
        source = definition()
        source["trigger"] = {
            "kind": "update",
            "object_key": "SchemaExample",
            "config": {"event": {"fields": ["quantity"]}},
        }
        await workflows.save(admin.id, identifier, 0, "Event pin", source)
        await workflows.publish(admin.id, identifier, 1)

        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)

        async def revision() -> str:
            return (
                await authorization.resolve(admin.id, "SchemaExample")
            ).model_revision

        commands = await harness.container.get(AuthorizedRecordCommands)
        row = await commands.create(
            admin.id,
            "SchemaExample",
            RecordCreate(await uow.execute(revision), {"name": "Event", "quantity": 1}),
        )
        with actor_context(admin.id):
            await commands.update(
                admin.id,
                "SchemaExample",
                row.id,
                RecordPatch(row.version, row.model_revision, {"quantity": 2}),
            )
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(
                    select(jobs.c.id).where(
                        jobs.c.handler == "workflow.event", jobs.c.status == "queued"
                    )
                )
            ).first() is not None
        disabled = deepcopy(source)
        cast(
            "dict[str, object]",
            cast("dict[str, object]", disabled["trigger"])["config"],
        )["enabled"] = False
        await workflows.save(admin.id, identifier, 2, "Disabled event", disabled)
        await workflows.publish(admin.id, identifier, 3)
        service = await harness.container.get(ConfigurationAdministration)
        before = await service.export(admin.id)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        fields(entity(candidate, "SchemaExample"))["quantity"]["archived"] = True
        with pytest.raises(RecordError):
            await service.preview(admin.id, candidate)
        await finish(await harness.container.get(WorkerHost))
        assert (await service.preview(admin.id, candidate))["applied"] is False

    run_identity_scenario(scenario)


@pytest.mark.parametrize("source_kind", ["record", "foreach", "step"])
def test_auxiliary_record_and_foreach_references_keep_field_dependencies(
    source_kind: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, business_definition())
        source = definition()
        source["trigger"] = {
            "kind": "update",
            "object_key": "SchemaExample",
            "config": {"event": {"fields": ["name"]}},
        }
        start: dict[str, object] = {"id": "start", "kind": "trigger", "label": "Start"}
        reference = {
            "record": "input.record.values.quantity",
            "foreach": "item.values.quantity",
            "step": "steps.create.values.quantity",
        }[source_kind]
        result: dict[str, object] = {
            "id": "end",
            "kind": "end",
            "label": "Result",
            "config": {"result": {"$ref": reference}},
        }
        body: dict[str, object] = {
            "nodes": [start, result],
            "edges": [{"source": "start", "target": "end"}],
        }
        source["graph"] = (
            {
                "nodes": [
                    start,
                    {
                        "id": "loop",
                        "kind": "foreach",
                        "label": "Every record",
                        "config": {"items": {"$ref": "input.records"}},
                        "body": body,
                    },
                    {"id": "end", "kind": "end", "label": "End"},
                ],
                "edges": [
                    {"source": "start", "target": "loop"},
                    {"source": "loop", "target": "end"},
                ],
            }
            if source_kind == "foreach"
            else body
        )
        if source_kind == "step":
            source["graph"] = {
                "nodes": [
                    start,
                    {
                        "id": "create",
                        "kind": "create",
                        "label": "Created record",
                        "config": {
                            "objectKey": "SchemaExample",
                            "values": {"name": "Without quantity"},
                        },
                    },
                    result,
                ],
                "edges": [
                    {"source": "start", "target": "create"},
                    {"source": "create", "target": "end"},
                ],
            }
        workflows = await harness.container.get(WorkflowAdministration)
        identifier = uuid4()
        await workflows.save(admin.id, identifier, 0, "Typed reference", source)
        await workflows.publish(admin.id, identifier, 1)
        service = await harness.container.get(ConfigurationAdministration)
        before = await service.export(admin.id)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        fields(entity(candidate, "SchemaExample"))["quantity"]["archived"] = True
        with pytest.raises(RecordError, match="Unknown workflow record field"):
            await service.preview(admin.id, candidate)
        assert await service.export(admin.id) == before

    run_identity_scenario(scenario)


def test_disabled_timer_retires_a_stale_queued_version_without_blocking() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        data = business_definition()
        fields(data)["dueAt"] = {"type": "datetime"}
        await apply_test_definitions(harness, data)
        source = definition()
        source["trigger"] = {
            "kind": "field_date",
            "object_key": "SchemaExample",
            "config": {"timer": {"actorId": str(admin.id), "fieldKey": "dueAt"}},
        }
        workflows = await harness.container.get(WorkflowAdministration)
        identifier = uuid4()
        await workflows.save(admin.id, identifier, 0, "Timer retirement", source)
        await workflows.publish(admin.id, identifier, 1)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(
                    select(jobs.c.id).where(
                        jobs.c.handler == "workflow.timer", jobs.c.status == "queued"
                    )
                )
            ).first() is not None
        disabled = deepcopy(source)
        cast(
            "dict[str, object]",
            cast("dict[str, object]", disabled["trigger"])["config"],
        )["enabled"] = False
        await workflows.save(admin.id, identifier, 2, "Disabled timer", disabled)
        await workflows.publish(admin.id, identifier, 3)
        service = await harness.container.get(ConfigurationAdministration)
        before = await service.export(admin.id)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        fields(entity(candidate, "SchemaExample"))["dueAt"]["archived"] = True
        await publish(service, admin.id, candidate)
        await finish(await harness.container.get(WorkerHost))
        assert (
            await (await harness.container.get(WorkflowExecutions)).page(
                admin.id, identifier
            )
            == ()
        )
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(
                    select(jobs.c.status).where(jobs.c.handler == "workflow.timer")
                )
            ).scalars().all() == ["succeeded"]

    run_identity_scenario(scenario)
