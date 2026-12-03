from __future__ import annotations

from datetime import UTC, datetime, timedelta
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import actor_context
from mp_crm.core.execution.json_codec import json_object
from mp_crm.core.workflows import event_deliveries, timer_planner
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.execution.tables import jobs
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from mp_crm.workers.host import WorkerHost
from tests.execution_support import OBJECT, document, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from datetime import tzinfo
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness
pytestmark = pytest.mark.integration
EXPECTED_DATE_DELIVERIES = 2


def definition(kind: str, settings: dict[str, object]) -> dict[str, object]:
    return {
        "name": "Timer",
        "trigger": {"kind": kind, "object_key": OBJECT, "config": {"timer": settings}},
        "graph": {
            "nodes": [
                {"id": "start", "kind": "trigger", "label": "Start"},
                {
                    "id": "end",
                    "kind": "end",
                    "label": "End",
                    "config": {"result": {"$ref": "input.scheduledAt"}},
                },
            ],
            "edges": [{"source": "start", "target": "end"}],
        },
    }


async def publish(
    harness: IdentityHarness, actor: UUID, kind: str, settings: dict[str, object]
) -> UUID:
    service = await harness.container.get(WorkflowAdministration)
    workflow = uuid4()
    await service.save(actor, workflow, 0, "Timer", definition(kind, settings))
    await service.publish(actor, workflow, 1)
    return workflow


def test_schedule_runs_once_and_new_publication_invalidates_old_timer() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        past = (datetime.now(UTC) - timedelta(seconds=1)).isoformat()
        settings: dict[str, object] = {"actorId": str(actor.id), "startAt": past}
        workflow = await publish(harness, actor.id, "schedule", settings)
        service = await harness.container.get(WorkflowAdministration)
        await service.save(
            actor.id, workflow, 2, "Timer", definition("schedule", settings)
        )
        await service.publish(actor.id, workflow, 3)
        await finish(await harness.container.get(WorkerHost))
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            actor.id, workflow
        )
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"
        assert runs[0]["result"] == past

    run_identity_scenario(scenario)


@pytest.mark.parametrize("clock_lead_seconds", [0, 60])
def test_field_date_reschedule_ignores_old_delivery_and_deduplicates_scan(
    clock_lead_seconds: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    class ApplicationClock:
        @staticmethod
        def now(tz: tzinfo | None = None) -> datetime:
            return datetime.now(tz) + timedelta(seconds=clock_lead_seconds)

    # Initial scans must be runnable at commit, even when application clocks
    # lead the PostgreSQL clock used by the durable queue's claim predicate.
    monkeypatch.setattr(timer_planner, "datetime", ApplicationClock)

    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        data = document()
        data["fields"] = {
            "name": {"type": "short_text", "required": True},
            "quantity": {"type": "integer"},
            "dueAt": {"type": "datetime"},
        }
        applier = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(data)])
        authorization = await harness.container.get(RecordAuthorization)
        revision = (
            await (await harness.container.get(IUnitOfWork)).execute(
                lambda: authorization.resolve(actor.id, OBJECT)
            )
        ).model_revision
        commands = await harness.container.get(AuthorizedRecordCommands)
        old = datetime.now(UTC) + timedelta(hours=1)
        record = await commands.create(
            actor.id,
            OBJECT,
            RecordCreate(revision, {"name": "Date", "dueAt": old.isoformat()}),
        )
        workflow = await publish(
            harness,
            actor.id,
            "field_date",
            {"actorId": str(actor.id), "fieldKey": "dueAt", "offsetSeconds": -60},
        )
        worker = await harness.container.get(WorkerHost)
        await finish(worker)
        # An unrelated update must not even construct a duplicate occurrence.
        with patch.object(
            event_deliveries, "date_request", wraps=event_deliveries.date_request
        ) as request:
            with actor_context(actor.id):
                record = await commands.update(
                    actor.id,
                    OBJECT,
                    record.id,
                    RecordPatch(record.version, revision, {"quantity": 42}),
                )
            request.assert_not_called()
        new = old + timedelta(hours=1)
        with actor_context(actor.id):
            await commands.update(
                actor.id,
                OBJECT,
                record.id,
                RecordPatch(record.version, revision, {"dueAt": new.isoformat()}),
            )
        async with harness.database.engine.begin() as connection:
            rows = (
                (
                    await connection.execute(
                        select(jobs).where(jobs.c.handler == "workflow.timer")
                    )
                )
                .mappings()
                .all()
            )
            dated = [
                row
                for row in rows
                if json_object(str(row["payload_json"])).get("kind") == "field_date"
            ]
            assert len(dated) == EXPECTED_DATE_DELIVERIES
            await connection.execute(
                update(jobs)
                .where(jobs.c.id.in_([row["id"] for row in dated]))
                .values(run_at=func.clock_timestamp())
            )
        await finish(worker)
        runs = await (await harness.container.get(WorkflowExecutions)).page(
            actor.id, workflow
        )
        assert len(runs) == 1
        assert runs[0]["status"] == "succeeded"
        assert runs[0]["result"] == (new - timedelta(seconds=60)).isoformat()

    run_identity_scenario(scenario)
