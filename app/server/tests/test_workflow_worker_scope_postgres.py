"""Actual worker transactions must not fence unrelated record writes."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.execution.context import actor_context
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.models import HandlerKey
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, next_job, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_timers_postgres import definition, publish

if TYPE_CHECKING:
    from mp_crm.core.execution.context import ExecutionContext
    from mp_crm.core.execution.models import JobBatchResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize(
    "handler_name", ["workflow.timer", "workflow.event", "workflow.step"]
)
def test_worker_scope_allows_independent_record_patch(handler_name: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(
                connection,
                [
                    parse_definition(
                        {
                            "formatVersion": 2,
                            "key": "WorkerIndependent",
                            "titleField": "name",
                            "fields": {"name": {"type": "short_text"}},
                        }
                    )
                ],
            )
        writer = await harness.container.get(RecordWriter)
        independent = await writer.create("WorkerIndependent", {"name": "Before"})
        worker = await harness.container.get(WorkerHost)
        if handler_name == "workflow.event":
            administration = await harness.container.get(WorkflowAdministration)
            workflow_id = uuid4()
            body = definition("read", {})
            await administration.save(actor.id, workflow_id, 0, "Read event", body)
            await administration.publish(actor.id, workflow_id, 1)
            with actor_context(actor.id):
                await (await harness.container.get(AuthorizedRecordQueries)).get(
                    actor.id, OBJECT, record.id, observe=True
                )
        else:
            await publish(
                harness,
                actor.id,
                "schedule",
                {
                    "actorId": str(actor.id),
                    "startAt": (datetime.now(UTC) - timedelta(seconds=1)).isoformat(),
                },
            )
            if handler_name == "workflow.step":
                assert (await next_job(worker.once)).status == "succeeded"
        handlers = await harness.container.get(HandlerRegistry)
        handler = handlers.get(HandlerKey(handler_name, 1))
        execute = handler.execute
        entered, release = asyncio.Event(), asyncio.Event()

        async def held(
            context: ExecutionContext, payload: dict[str, object]
        ) -> JobBatchResult | None:
            result = await execute(context, payload)
            entered.set()
            await release.wait()
            return result

        with patch.object(handler, "execute", side_effect=held):
            task = asyncio.create_task(next_job(worker.once))
            try:
                await asyncio.wait_for(entered.wait(), timeout=5)
                updated = await asyncio.wait_for(
                    writer.update(
                        "WorkerIndependent",
                        independent.id,
                        independent.version,
                        {"name": "Independent"},
                    ),
                    timeout=2,
                )
                assert updated.values["name"] == "Independent"
                assert not task.done()
            finally:
                release.set()
                result = await task
            assert result.status == "succeeded"

    run_identity_scenario(scenario)
