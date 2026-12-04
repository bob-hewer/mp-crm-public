"""Unchanged logical contracts do not reopen drift in active pinned versions."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import delete

from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.errors import WorkflowConfigurationError
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.workflows.tables import actions
from mp_crm.records.errors import RecordError
from mp_crm.records.schema import SchemaApplier
from tests.execution_support import OBJECT, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_metadata_prototypes_postgres import entity, fields, publish
from tests.test_workflow_publication_validation_postgres import create, save, workflow

if TYPE_CHECKING:
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def appended() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "AppendExample",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "assignee": {"type": "relation"},
        },
        "relations": {
            "assignee": {
                "kind": "many_to_one",
                "sourceField": "assignee",
                "target": "User",
            }
        },
    }


async def legacy_pin(
    harness: IdentityHarness,
) -> tuple[UUID, UUID, ConfigurationAdministration, dict[str, object]]:
    actor, _ = await setup(harness)
    service = await harness.container.get(ConfigurationAdministration)
    initial = cast("dict[str, object]", (await service.export(actor.id))["bundle"])
    catalog = uuid4()
    cast("list[object]", initial["catalogs"]).append(
        {
            "id": str(catalog),
            "key": "append_options",
            "label": "Append options",
            "items": [{"id": str(uuid4()), "key": "one", "label": "One"}],
        }
    )
    fields(entity(initial, OBJECT))["choice"] = {
        "type": "enum",
        "config": {"optionSource": {"kind": "catalog", "catalogId": str(catalog)}},
    }
    await publish(service, actor.id, initial)
    identifier = await save(harness, actor.id, workflow(create()))
    authoring = await harness.container.get(WorkflowAdministration)
    await authoring.publish(actor.id, identifier, 1)
    await (await harness.container.get(WorkflowExecutions)).invoke(
        actor.id, identifier, "pin-before-legacy-drift", {}
    )
    baseline = cast("dict[str, object]", (await service.export(actor.id))["bundle"])
    quantity = fields(entity(baseline, OBJECT))["quantity"]
    quantity["required"] = True
    quantity.pop("defaultValue", None)
    # Explicit legacy/restored drift fixture, independent of the safe publisher.
    applier = await harness.container.get(SchemaApplier)
    with patch.object(applier, "_candidate_validation", None):
        await publish(service, actor.id, baseline)
    await authoring.save(
        actor.id,
        identifier,
        2,
        "Valid current, invalid pin",
        workflow(create({"name": "Created", "quantity": 7})),
    )
    await authoring.publish(actor.id, identifier, 3)
    return actor.id, identifier, service, await service.export(actor.id)


def test_identical_and_append_only_publish_preserve_invalid_active_pin() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, identifier, service, before = await legacy_pin(harness)
        baseline = cast("dict[str, object]", before["bundle"])
        assert (await service.preview(actor, baseline))["applied"] is False
        await publish(service, actor, baseline)
        assert await service.export(actor) == before
        candidate = deepcopy(baseline)
        cast("list[object]", candidate["entities"]).append(appended())
        await publish(service, actor, candidate)
        after = cast("dict[str, object]", (await service.export(actor))["bundle"])
        assert entity(after, "User") == entity(baseline, "User")
        assert entity(after, OBJECT) == entity(baseline, OBJECT)
        assert entity(after, "AppendExample")["key"] == "AppendExample"
        history = await (await harness.container.get(WorkflowExecutions)).page(
            actor, identifier
        )
        assert len(history) == 1
        assert history[0]["status"] in {"queued", "running"}

    run_identity_scenario(scenario)


@pytest.mark.parametrize("change", ["required", "archive", "options", "inverse"])
def test_existing_contract_changes_still_validate_invalid_pins(change: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, before = await legacy_pin(harness)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        if change == "required":
            fields(entity(candidate, OBJECT))["name"]["required"] = False
        elif change == "archive":
            fields(entity(candidate, OBJECT))["choice"]["archived"] = True
        elif change == "options":
            catalogs = cast("list[dict[str, object]]", candidate["catalogs"])
            catalog = next(item for item in catalogs if item["key"] == "append_options")
            catalog["label"] = "Changed catalog, unchanged entity source"
        else:
            added = appended()
            relation = cast("dict[str, dict[str, object]]", added["relations"])
            relation["assignee"]["target"] = OBJECT
            relation["assignee"]["targetField"] = "appendItems"
            fields(entity(candidate, OBJECT))["appendItems"] = {"type": "relation_many"}
            cast("list[object]", candidate["entities"]).append(added)
        with pytest.raises(RecordError, match="Required field 'quantity' is missing"):
            await service.preview(actor, candidate)
        assert await service.export(actor) == before

    run_identity_scenario(scenario)


def test_append_only_rejects_invalid_relation_and_partial_storage() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, before = await legacy_pin(harness)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        added = appended()
        added["relations"] = {}
        cast("list[object]", candidate["entities"]).append(added)
        with pytest.raises(RecordError, match="Orphan relation"):
            await service.preview(actor, candidate)
        async with harness.database.engine.begin() as connection:
            await connection.run_sync(actions.drop)
        with pytest.raises(RecordError, match="Partial workflow storage"):
            await service.preview(actor, before["bundle"])

    run_identity_scenario(scenario)


def test_unchanged_contracts_still_reject_missing_action_reference() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, identifier, service, _ = await legacy_pin(harness)
        authoring = await harness.container.get(WorkflowAdministration)
        action_id = uuid4()
        await authoring.save_action(
            actor,
            action_id,
            0,
            Action(key="append_probe", label="Append probe", object_key=OBJECT),
        )
        draft = workflow(create({"name": "Created", "quantity": 7}))
        draft["trigger"] = {"kind": "action", "config": {"actionId": str(action_id)}}
        await authoring.save(actor, identifier, 4, "Action reference", draft)
        await authoring.publish(actor, identifier, 5)
        # Emulate restored action-catalog corruption in this disposable schema.
        async with harness.database.engine.begin() as connection:
            await connection.execute(delete(actions).where(actions.c.id == action_id))
        # Exercise unchanged contracts. Export after editing the workflow, since
        # configuration bundles also carry the current authored drafts.
        current = await service.export(actor)
        with pytest.raises(
            WorkflowConfigurationError, match="Published workflow action is unavailable"
        ):
            await service.preview(actor, current["bundle"])

    run_identity_scenario(scenario)


def test_core_type_change_still_requires_explicit_migration() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _, service, before = await legacy_pin(harness)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        fields(entity(candidate, OBJECT))["quantity"]["type"] = "decimal"
        definitions = ConfigurationBundle.parse(candidate).definitions
        applier = await harness.container.get(SchemaApplier)
        with pytest.raises(
            RecordError, match="type conversion requires a separate migration"
        ):
            async with harness.database.engine.begin() as connection:
                await applier.preview_definitions(connection, list(definitions))
        assert await service.export(actor) == before

    run_identity_scenario(scenario)
