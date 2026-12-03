"""Workflow snapshots are prepared by publishers, never by browser readers."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.execution.changes import Change
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.event_conditions import WorkflowEventConditions
from mp_crm.core.workflows.event_deliveries import WorkflowEventDeliveries
from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.orm.calculations.locking import lock_calculations, set_operation_mode
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows.executions import WorkflowExecutionRepository
from mp_crm.orm.workflows.prepared import PreparedWorkflowCatalogue
from mp_crm.orm.workflows.repository import WorkflowRepository
from mp_crm.records.errors import ValueValidationError
from tests.execution_support import ExpectedRollbackError, context
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_subscription_selector_postgres import (
    published_definition,
    seed_published,
)

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_action_descriptors_are_prepared_and_detached() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        key = f"Prepared{uuid4().hex}"
        definition = published_definition(key, "action")
        action = Action(
            key="start",
            label="Start",
            object_key=key,
            scope="record",
        )
        definition = definition.model_copy(
            update={
                "trigger": definition.trigger.model_copy(
                    update={"config": {"action": action.model_dump(mode="json")}}
                )
            }
        )
        await seed_published(harness, [definition])
        owner = PreparedWorkflowCatalogue()
        await owner.warm(harness.database.engine)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = WorkflowExecutionRepository(raw)
        repository.configure_prepared(owner)

        async def read() -> None:
            set_operation_mode(raw.session, read=True)
            with (
                patch.object(raw.session, "execute", side_effect=AssertionError("SQL")),
                patch.object(
                    Action, "model_validate", side_effect=AssertionError("compile")
                ),
            ):
                first = await repository.published_actions(key, "record")
                assert first[0]["label"] == "Start"
                first[0]["label"] = "Changed"
                assert (await repository.published_actions(key, "compact"))[0][
                    "label"
                ] == "Start"
                assert await repository.published_actions(key, "list") == ()

        await raw.execute(read)

    run_identity_scenario(scenario)


@pytest.mark.parametrize("count", [0, 1, 10])
@pytest.mark.parametrize("kind", ["action", "read", "update"])
def test_prepared_matching_has_no_sql_compilation_or_fill(
    count: int, kind: str
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        key = f"Prepared{uuid4().hex}"
        if count:
            await seed_published(harness, [published_definition(key, kind)] * count)
        owner = PreparedWorkflowCatalogue()
        candidate = await owner.warm(harness.database.engine)
        assert owner.ready_revision == candidate.revision
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = WorkflowExecutionRepository(raw)
        repository.configure_prepared(owner)
        conditions = await harness.container.get(WorkflowEventConditions)
        resolver = WorkflowEventDeliveries(
            repository,
            conditions,
            await harness.container.get(WorkflowRecordOutputs),
        )

        async def read() -> None:
            set_operation_mode(raw.session, read=True)
            with (
                patch.object(raw.session, "execute", side_effect=AssertionError("SQL")),
                patch.object(
                    raw, "defer_after_success", side_effect=AssertionError("fill")
                ),
                patch.object(
                    Definition,
                    "model_validate_json",
                    side_effect=AssertionError("compile"),
                ),
                patch.object(
                    EventSettings,
                    "model_validate",
                    side_effect=AssertionError("event compile"),
                ),
            ):
                for _ in range(100):
                    selected = await repository.published_matching(key, (kind,))
                    assert len(selected) == count
                    if selected:
                        selected[0].definition.trigger.config["mutated"] = True
                assert await repository.published_matching("Other", (kind,)) == ()
                if kind in {"read", "update"}:
                    change = Change(
                        f"record.{kind}", key, uuid4(), "{}", context(uuid4())
                    )
                    deliveries = await resolver.resolve(
                        change, {"eventId": str(uuid4())}
                    )
                    assert len(deliveries) == count
            if count:
                assert (
                    "mutated"
                    not in owner.matching(key, (kind,))[0].definition.trigger.config
                )

        await raw.execute(read)

    run_identity_scenario(scenario)


def test_unready_reads_fail_without_sql_or_fill() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = WorkflowExecutionRepository(raw)
        repository.configure_prepared(PreparedWorkflowCatalogue())

        async def read() -> None:
            set_operation_mode(raw.session, read=True)
            with (
                patch.object(raw.session, "execute", side_effect=AssertionError("SQL")),
                pytest.raises(ConfigurationUnavailableError),
            ):
                await repository.published_matching("Missing", ("action",))

        await raw.execute(read)

    run_identity_scenario(scenario)


def test_candidate_rollback_own_writes_and_atomic_validation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        key = f"Prepared{uuid4().hex}"
        definition = published_definition(key)
        await seed_published(harness, [definition])
        owner = PreparedWorkflowCatalogue()
        original = await owner.warm(harness.database.engine)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = WorkflowExecutionRepository(raw)
        repository.configure_prepared(owner)
        writer = WorkflowRepository(raw)
        flow = owner.matching(key, ("update",))[0]
        disabled = definition.model_copy(
            update={
                "trigger": definition.trigger.model_copy(
                    update={"config": {"enabled": False}}
                )
            }
        )

        async def write(*, rollback: bool) -> None:
            await lock_calculations(raw.session)
            await writer.publish(
                flow.workflow_id, 2, disabled.model_dump_json(), disabled.checksum()
            )
            own = await repository.published_matching(key, ("update",))
            assert own[0].definition.trigger.config["enabled"] is False
            candidate = await owner.prepare(raw.session)
            assert candidate.revision != original.revision
            assert owner.ready_revision == original.revision
            if rollback:
                raise ExpectedRollbackError

            async def install() -> None:
                owner.install(candidate)

            raw.defer_after_success(install)

        with pytest.raises(ExpectedRollbackError):
            await raw.execute(lambda: write(rollback=True))
        assert owner.ready_revision == original.revision
        await raw.execute(lambda: write(rollback=False))
        assert owner.ready_revision != original.revision
        assert (
            owner.matching(key, ("update",))[0].definition.trigger.config["enabled"]
            is False
        )
        committed = owner.ready_revision
        malformed = replace(
            original, versions=(replace(original.versions[0], checksum="bad"),)
        )
        with pytest.raises(ValueValidationError):
            owner.install(malformed)
        assert owner.ready_revision == committed

    run_identity_scenario(scenario)
