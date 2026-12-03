"""Deployment preserves workflow activation and immutable release receipts."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import select, text

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.deployment_state import (
    release_contract,
)
from mp_crm.orm.workflows.tables import versions, workflows
from tests.test_deployment_postgres import migrator
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
UNFINISHED: dict[str, object] = {"name": "Unfinished", "graph": {"nodes": []}}


@pytest.mark.parametrize(
    ("previous_version", "target_version"),
    [("0.1.0-alpha.1", "0.1.0-alpha.1"), ("0.1.0-alpha.1", "0.1.0-alpha.2")],
)
def test_deployment_preserves_workflow_activation_and_receipts(
    previous_version: str, target_version: str
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        migration = await migrator(harness)
        assert await migration.migrate(previous_version) is True
        service = await harness.container.get(WorkflowAdministration)
        expected_states: dict[UUID, tuple[bool, int]] = {}
        first_id = uuid4()
        for index, enabled in enumerate((None, False, True)):
            workflow_id = first_id if index == 0 else uuid4()
            draft: dict[str, object] = {
                "name": "Activation upgrade",
                "trigger": {
                    "kind": "action",
                    "config": {} if enabled is None else {"enabled": enabled},
                },
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {"id": "end", "kind": "end", "label": "End"},
                    ],
                    "edges": [{"source": "start", "target": "end"}],
                },
            }
            await service.save(actor.id, workflow_id, 0, "Activation upgrade", draft)
            await service.publish(actor.id, workflow_id, 1)
            expected_states[workflow_id] = (enabled is not False, 0)
        await service.save(actor.id, first_id, 2, "Unfinished", UNFINISHED)
        draft_id = uuid4()
        await service.save(actor.id, draft_id, 0, "Draft only", UNFINISHED)
        expected_states[draft_id] = (False, 0)
        owner_rows = select(
            workflows.c.id,
            workflows.c.name,
            workflows.c.revision,
            workflows.c.draft_json,
            workflows.c.published_version_id,
            workflows.c.updated_at,
        ).order_by(workflows.c.id)
        async with harness.database.engine.begin() as connection:
            clean_storage = await connection.run_sync(storage_contract)
            original_workflows = (await connection.execute(owner_rows)).all()
            original_versions = (
                await connection.execute(select(versions).order_by(versions.c.id))
            ).all()
            historical = await release_contract(connection, previous_version)
        assert not (await migration.plan(target_version)).changed_tables
        assert await migration.migrate(target_version, refresh_local_factory=True) is (
            previous_version != target_version
        )
        async with harness.database.engine.connect() as connection:
            assert (await connection.run_sync(storage_contract))[
                "mp_workflow"
            ] == clean_storage["mp_workflow"]
            assert (await connection.execute(owner_rows)).all() == original_workflows
            assert (
                await connection.execute(select(versions).order_by(versions.c.id))
            ).all() == original_versions
            states = {
                row.id: (row.active, row.activation_generation)
                for row in (
                    await connection.execute(
                        select(
                            workflows.c.id,
                            workflows.c.active,
                            workflows.c.activation_generation,
                        )
                    )
                ).all()
            }
            assert states == expected_states
            assert (
                await release_contract(connection, previous_version),
                (await release_contract(connection, target_version)).service_contract[
                    "mp_workflow"
                ],
            ) == (
                historical,
                clean_storage["mp_workflow"],
            )
        paused = await service.set_active(actor.id, first_id, 3, active=False)
        assert paused["draft"] == UNFINISHED
        assert await migration.migrate(target_version) is False
        assert not (await migration.plan(target_version)).changed_tables
        async with harness.database.engine.connect() as connection:
            assert await release_contract(connection, previous_version) == historical
            assert (
                await connection.execute(
                    select(workflows.c.active, workflows.c.activation_generation).where(
                        workflows.c.id == first_id
                    )
                )
            ).one() == (False, 1)
        assert (await migration.rollback(previous_version, plan=True)).compatible
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                text("ALTER TABLE mp_workflow ALTER COLUMN active DROP NOT NULL")
            )
        with pytest.raises(IdentitySchemaError, match="mp_workflow"):
            await migration.rollback(previous_version, plan=True)

    run_identity_scenario(scenario, timeout=90)
