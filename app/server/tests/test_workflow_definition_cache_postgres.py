"""Cached graph validation preserves publication freshness and isolated configs."""

from __future__ import annotations

from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import insert, update

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.orm.workflows.tables import versions, workflows
from mp_crm.records.errors import ValueValidationError
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_subscription_selector_postgres import (
    published_definition,
    seed_published,
)

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_warm_definition_is_isolated_and_current_publication_is_checked() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        definition = published_definition(f"Cache{uuid4().hex}")
        ids = await seed_published(harness, [definition])
        repository = await harness.container.get(IWorkflowExecutionRepository)
        uow = await harness.container.get(IUnitOfWork)
        first = await uow.execute(lambda: repository.version(ids[0]), read=True)
        first.definition.trigger.config["enabled"] = False
        first.definition.graph.nodes[0].config["mutated"] = True
        with patch.object(
            Definition, "model_validate_json", wraps=Definition.model_validate_json
        ) as parse:
            second = await uow.execute(lambda: repository.version(ids[0]), read=True)
            current = await uow.execute(
                lambda: repository.published(first.workflow_id), read=True
            )
            assert parse.call_count == 0
        assert second.definition.trigger.config == {}
        assert second.definition.graph.nodes[0].config == {}
        assert current.definition == definition
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(workflows)
                .where(workflows.c.id == first.workflow_id)
                .values(published_version_id=None)
            )
        assert (
            await uow.execute(
                lambda: repository.published_matching(
                    str(definition.trigger.object_key), ("update",)
                ),
                read=True,
            )
            == ()
        )
        corrupt_id = uuid4()
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                insert(versions).values(
                    id=corrupt_id,
                    workflow_id=first.workflow_id,
                    definition_json=definition.model_dump_json(),
                    checksum="invalid",
                )
            )
        with pytest.raises(ValueValidationError, match="checksum"):
            await uow.execute(lambda: repository.version(corrupt_id), read=True)

    run_identity_scenario(scenario)
