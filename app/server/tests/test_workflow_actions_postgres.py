from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.workflows.action_invocations import ActionRequest, WorkflowActions
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.api_catalogue import WorkflowApiCatalogue
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import ValueValidationError, VersionConflictError
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, document, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness
pytestmark = pytest.mark.integration


def test_action_uses_published_config_authorized_record_and_durable_run() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        actions = await harness.container.get(WorkflowActions)
        workflow_id = uuid4()
        draft: dict[str, object] = {
            "name": "Record action",
            "trigger": {
                "kind": "action",
                "object_key": OBJECT,
                "config": {
                    "action": {
                        "key": "show",
                        "label": "Show record",
                        "object_key": OBJECT,
                        "target": "record",
                        "placements": [{"surface": "record", "position": -10}],
                    }
                },
            },
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "end",
                        "kind": "end",
                        "label": "End",
                        "config": {"result": {"$ref": "input.record"}},
                    },
                ],
                "edges": [{"source": "start", "target": "end"}],
            },
        }
        await admin.save(actor.id, workflow_id, 0, "Record action", draft)
        assert await actions.list(actor.id, OBJECT, "record") == ()
        await admin.publish(actor.id, workflow_id, 1)
        listed = await actions.list(actor.id, OBJECT, "record")
        assert listed[0]["label"] == "Show record"
        assert listed[0]["scope"] == "record"
        assert (await actions.list(actor.id, OBJECT, "compact")) == listed
        assert (await actions.list(actor.id, OBJECT, "modal")) == listed
        assert await actions.list(actor.id, OBJECT, "list") == ()
        with pytest.raises(AccessDeniedError):
            await actions.list(uuid4(), OBJECT, "record")
        request = ActionRequest(OBJECT, (record.id,), "button-click", "record")
        run = await actions.invoke(actor.id, workflow_id, request)
        assert (await actions.invoke(actor.id, workflow_id, request)).id == run.id
        with pytest.raises(VersionConflictError):
            await actions.invoke(
                actor.id, workflow_id, ActionRequest(OBJECT, (), request.key, "record")
            )
        await finish(await harness.container.get(WorkerHost))
        executions = await harness.container.get(WorkflowExecutions)
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        assert isinstance(result["result"], dict)
        assert result["result"]["id"] == str(record.id)

    run_identity_scenario(scenario)


async def _check_scope_changes(
    harness: IdentityHarness,
    actor_id: UUID,
    workflow_id: UUID,
    action_id: UUID,
    action: Action,
) -> None:
    admin = await harness.container.get(WorkflowAdministration)
    actions = await harness.container.get(WorkflowActions)
    await admin.save_action(
        actor_id,
        action_id,
        2,
        action.model_copy(update={"mode": "api", "scope": "object"}),
    )
    assert await actions.list(actor_id, OBJECT, "object") == ()
    await actions.invoke(actor_id, workflow_id, ActionRequest(OBJECT, (), "api-only"))
    with pytest.raises(VersionConflictError):
        await admin.save_action(actor_id, action_id, 1, action)
    await admin.save_action(
        actor_id, action_id, 3, action.model_copy(update={"scope": "selection"})
    )
    assert await actions.list(actor_id, OBJECT, "object") == ()
    assert (await actions.list(actor_id, OBJECT, "bulk"))[0]["scope"] == "selection"
    with pytest.raises(ValueValidationError):
        await actions.invoke(
            actor_id,
            workflow_id,
            ActionRequest(OBJECT, (), "empty-selection", "selection"),
        )
    other_object = "OtherExecutionItem"
    applier = await harness.container.get(SchemaApplier)
    async with harness.database.engine.begin() as connection:
        await applier.apply_definitions(
            connection, [parse_definition({**document(), "key": other_object})]
        )
    await admin.save_action(
        actor_id,
        action_id,
        4,
        action.model_copy(update={"object_key": other_object, "scope": "object"}),
    )
    assert await actions.list(actor_id, OBJECT, "record") == ()
    assert (await actions.list(actor_id, other_object, "list"))[0][
        "object_key"
    ] == other_object


def test_action_catalogue_changes_apply_without_republishing_graph() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        actions = await harness.container.get(WorkflowActions)
        action_id, workflow_id = uuid4(), uuid4()
        action = Action.model_validate(
            {
                "key": "approve",
                "label": "Original",
                "object_key": OBJECT,
                "placements": [{"surface": "record", "position": 10}],
            }
        )
        saved = await admin.save_action(actor.id, action_id, 0, action)
        assert saved["revision"] == 1
        assert len(await admin.list_actions(actor.id)) == 1
        with pytest.raises(IdentityAccessDeniedError):
            await admin.list_actions(uuid4())
        with pytest.raises(VersionConflictError):
            await admin.save_action(actor.id, action_id, 0, action)
        draft: dict[str, object] = {
            "name": "Untitled-01",
            "trigger": {"kind": "action", "config": {"actionId": str(action_id)}},
            "graph": {
                "nodes": [{"id": "start", "kind": "trigger", "label": "Start"}],
                "edges": [],
            },
        }
        await admin.save(actor.id, workflow_id, 0, "Untitled-01", draft)
        publication = await admin.publish(actor.id, workflow_id, 1)
        repository = await harness.container.get(IWorkflowExecutionRepository)
        uow = await harness.container.get(IUnitOfWork)
        original_version = await uow.execute(
            lambda: repository.version(UUID(str(publication["publishedVersionId"]))),
            read=True,
        )
        expected_position = -50
        await admin.save_action(
            actor.id,
            action_id,
            1,
            action.model_copy(
                update={
                    "label": "Updated",
                    "scope": "object",
                    "variant": "solid",
                    "color": "#efb100",
                    "icon": "star",
                    "icon_only": True,
                    "position": expected_position,
                }
            ),
        )
        assert await actions.list(actor.id, OBJECT, "record") == ()
        listed = (await actions.list(actor.id, OBJECT, "object"))[0]
        assert listed["label"] == "Updated"
        assert listed["variant"] == "solid"
        assert listed["color"] == "#efb100"
        assert listed["icon"] == "star"
        assert listed["iconOnly"] is True
        assert listed["position"] == expected_position
        stored_version = await uow.execute(
            lambda: repository.version(original_version.id), read=True
        )
        assert stored_version.definition == original_version.definition
        assert (await admin.get(actor.id, workflow_id))[
            "publishedVersionId"
        ] == publication["publishedVersionId"]
        with pytest.raises(ValueValidationError):
            await actions.invoke(
                actor.id, workflow_id, ActionRequest(OBJECT, (), "old-scope", "record")
            )
        run = await actions.invoke(
            actor.id, workflow_id, ActionRequest(OBJECT, (), "new-scope", "object")
        )
        assert str(run.version_id) == publication["publishedVersionId"]
        catalogue = await harness.container.get(WorkflowApiCatalogue)
        assert (await catalogue.get(actor.id, (OBJECT,)))[0]["scope"] == "object"

        await _check_scope_changes(harness, actor.id, workflow_id, action_id, action)
        second = await admin.save(actor.id, uuid4(), 0, "Untitled-01", draft)
        assert second["name"] == "Untitled-02"

    run_identity_scenario(scenario)
