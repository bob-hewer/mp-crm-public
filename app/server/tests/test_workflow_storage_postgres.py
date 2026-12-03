from __future__ import annotations

import json
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import select, update
from sqlalchemy.exc import DBAPIError
from sqlalchemy.schema import DropTable

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_change_recorder import IChangeRecorder
from mp_crm.core.workflows.action_invocations import ActionRequest, WorkflowActions
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.publication import WorkflowPublication
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.repository import WorkflowRepository
from mp_crm.orm.workflows.schema import WorkflowSchema
from mp_crm.orm.workflows.tables import (
    versions,
    wait_sources,
)
from mp_crm.records.errors import DefinitionError, VersionConflictError
from tests.execution_support import OBJECT, setup
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_workflow_publication_is_immutable_and_revision_fenced() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with harness.database.engine.begin() as connection:
            assert not await WorkflowSchema.install(connection)
        actor = await harness.bootstrap()
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        uow = await harness.container.get(IUnitOfWork)
        repository = WorkflowRepository(raw)
        service = WorkflowAdministration(
            uow,
            await harness.container.get(AdministrativeAuthorization),
            repository,
            await harness.container.get(IChangeRecorder),
            await harness.container.get(WorkflowPublication),
            await harness.container.get(IConfigurationRepository),
            await harness.container.get(ISourceArchive),
        )
        workflow_id = uuid4()
        draft: dict[str, object] = {
            "name": "Example",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {"id": "end", "kind": "end", "label": "End"},
                ],
                "edges": [{"source": "start", "target": "end"}],
            },
        }
        saved = await service.save(actor.id, workflow_id, 0, "Example", draft)
        assert saved["revision"] == 1
        published = await service.publish(actor.id, workflow_id, 1)
        assert published["publishedVersionId"] is not None
        # A partial owner must fail validation without rewriting the publication.
        async with harness.database.engine.begin() as connection:
            transaction = await connection.begin_nested()
            try:
                await connection.execute(DropTable(wait_sources))
                with pytest.raises(DefinitionError, match="Partial workflow storage"):
                    await WorkflowSchema.install(connection)
            finally:
                await transaction.rollback()
        assert (await service.get(actor.id, workflow_id))[
            "publishedVersionId"
        ] == published["publishedVersionId"]
        with pytest.raises(VersionConflictError):
            await service.save(actor.id, workflow_id, 1, "Stale", draft)
        changed = await service.save(
            actor.id, workflow_id, 2, "New draft", {**draft, "name": "New draft"}
        )
        assert changed["publishedVersionId"] == published["publishedVersionId"]
        async with harness.database.engine.begin() as connection:
            assert len((await connection.execute(select(versions))).all()) == 1
        root = harness.settings.configuration_source_root
        assert root is not None
        path = root / "metadata" / "workflows" / f"{workflow_id}.json"
        source = json.loads(path.read_bytes())
        assert source == {
            "id": str(workflow_id),
            "name": "New draft",
            "draft": changed["draft"],
        }
        source["name"] = "Editable on disk"
        path.write_text(json.dumps(source), encoding="utf-8")
        config = await harness.container.get(ConfigurationAdministration)
        assert (await config.apply_files(actor.id, rebuild=False))["changed"]
        updated = await service.get(actor.id, workflow_id)
        assert updated["name"] == source["name"]
        assert updated["publishedVersionId"] == published["publishedVersionId"]
        with pytest.raises(DBAPIError):
            async with harness.database.engine.begin() as connection:
                await connection.execute(update(versions).values(checksum="tampered"))

    run_identity_scenario(scenario)


def test_legacy_authored_action_is_normalized_and_invocable() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        admin = await harness.container.get(WorkflowAdministration)
        runtime = await harness.container.get(WorkflowActions)
        workflow_id = uuid4()
        expected_position = 7
        legacy: dict[str, object] = {
            "key": "approve",
            "label": "Approve",
            "object_key": OBJECT,
            "target": "record",
            "placements": [
                {"surface": "list", "position": -9},
                {"surface": "compact", "position": 7},
            ],
        }
        draft: dict[str, object] = {
            "name": "Legacy scopes",
            "trigger": {
                "kind": "action",
                "object_key": OBJECT,
                "config": {"action": legacy},
            },
            "graph": {
                "nodes": [{"id": "start", "kind": "trigger", "label": "Start"}],
                "edges": [],
            },
        }
        await admin.save(actor.id, workflow_id, 0, "Legacy scopes", draft)
        await admin.publish(actor.id, workflow_id, 1)
        async with harness.database.engine.begin() as connection:
            before = (await connection.execute(select(versions))).mappings().one()
            immutable_source, immutable_checksum = (
                before["definition_json"],
                before["checksum"],
            )
            assert not await WorkflowSchema.install(connection)
            after = (await connection.execute(select(versions))).mappings().one()
            assert (after["definition_json"], after["checksum"]) == (
                immutable_source,
                immutable_checksum,
            )
        assert (await runtime.list(actor.id, OBJECT, "record"))[0]["scope"] == "record"
        assert (await runtime.list(actor.id, OBJECT, "compact"))[0][
            "position"
        ] == expected_position
        assert await runtime.list(actor.id, OBJECT, "object") == ()
        request = ActionRequest(
            OBJECT, (record.id,), "legacy-authored-action", "record"
        )
        run = await runtime.invoke(actor.id, workflow_id, request)
        assert (await runtime.invoke(actor.id, workflow_id, request)).id == run.id

    run_identity_scenario(scenario)
