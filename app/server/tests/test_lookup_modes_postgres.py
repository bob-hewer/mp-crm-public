"""Persisted copy state survives transactions and explicit field rebuilds."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.bootstrap.container import create_container
from mp_crm.calculations.rebuild_actions import CalculationRebuildActions
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.orm.calculations import rebuild
from mp_crm.orm.execution.tables import events, jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference, RelationOperation
from mp_crm.workers.host import WorkerHost
from tests.execution_support import next_job
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("mode", ["copy_once", "copy_on_relation_change"])
def test_lookup_copy_marker_rolls_back_with_relation_and_value(mode: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        cast("dict[str, object]", documents[1]["fields"])["projectName"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "project.name", "mode": mode}},
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        first = await writer.create("CalcProject", {"name": "Rolled back"})
        second = await writer.create("CalcProject", {"name": "Committed"})
        item = await writer.create("CalcItem", {"name": "Item"})
        uow = await harness.container.get(IUnitOfWork)

        async def aborted() -> None:
            changed = await set_test_project(harness, admin.id, item, first)
            assert changed.values["projectName"] == "Rolled back"
            message = "abort fixture"
            raise RuntimeError(message)

        with pytest.raises(RuntimeError, match="abort fixture"):
            await uow.execute(aborted)
        restored = await reader.get("CalcItem", item.id)
        assert restored.version == item.version
        assert restored.values["projectName"] is None
        committed = await set_test_project(harness, admin.id, restored, second)
        assert committed.values["projectName"] == "Committed"
        authorization = await harness.container.get(RecordAuthorization)
        relations = await harness.container.get(AuthorizedRelations)

        async def revision() -> str:
            return (await authorization.resolve(admin.id, "CalcItem")).model_revision

        model_revision = await uow.execute(revision)
        with pytest.raises(VersionConflictError):
            await relations.mutate(
                admin.id,
                RelationRequest(
                    RelationAddress(
                        "CalcItem",
                        "project",
                        RecordReference("CalcItem", item.id),
                        reverse=False,
                    ),
                    restored.version,
                    model_revision,
                    "set",
                    RecordReference("CalcProject", first.id),
                ),
            )
        assert (await reader.get("CalcItem", item.id)).values[
            "projectName"
        ] == "Committed"

    run_identity_scenario(scenario)


@pytest.mark.parametrize("mode", ["copy_once", "copy_on_relation_change"])
def test_lookup_tracks_intermediate_collection_membership(mode: str) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        cast("dict[str, object]", documents[0]["fields"])["tags"] = {
            "type": "relation_many"
        }
        documents[0]["relations"] = {
            "tags": {"kind": "many_to_many", "sourceField": "tags", "target": "CalcTag"}
        }
        documents.append(
            {
                "formatVersion": 2,
                "key": "CalcTag",
                "titleField": "name",
                "fields": {"name": {"type": "short_text"}},
            }
        )
        cast("dict[str, object]", documents[1]["fields"])["projectName"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "project.tags.name", "mode": mode}},
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        project = await writer.create("CalcProject", {"name": "Project"})
        item = await writer.create("CalcItem", {"name": "Item"})
        first = await writer.create("CalcTag", {"name": "First"})
        second = await writer.create("CalcTag", {"name": "Second"})
        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)
        relations = await harness.container.get(AuthorizedRelations)

        async def attach(tag: RecordResult, operation: RelationOperation) -> None:
            current = await reader.get("CalcProject", project.id)

            async def revision() -> str:
                return (
                    await authorization.resolve(admin.id, "CalcProject")
                ).model_revision

            await relations.mutate(
                admin.id,
                RelationRequest(
                    RelationAddress(
                        "CalcProject",
                        "tags",
                        RecordReference("CalcProject", project.id),
                    ),
                    current.version,
                    await uow.execute(revision),
                    operation,
                    RecordReference("CalcTag", tag.id),
                ),
            )

        await attach(first, "link")
        item = await set_test_project(harness, admin.id, item, project)
        assert item.values["projectName"] == ("First",)
        await attach(second, "link")
        current = await reader.get("CalcItem", item.id)
        expected = (
            {"First", "Second"} if mode == "copy_on_relation_change" else {"First"}
        )
        assert set(cast("tuple[str, ...]", current.values["projectName"])) == expected
        second = await reader.get("CalcTag", second.id)
        await writer.update("CalcTag", second.id, second.version, {"name": "Changed"})
        current = await reader.get("CalcItem", item.id)
        assert set(cast("tuple[str, ...]", current.values["projectName"])) == expected
        await attach(first, "unlink")
        expected = {"Changed"} if mode == "copy_on_relation_change" else {"First"}
        current = await reader.get("CalcItem", item.id)
        assert set(cast("tuple[str, ...]", current.values["projectName"])) == expected

    run_identity_scenario(scenario)


@pytest.mark.parametrize("mode", ["sync", "copy_once", "copy_on_relation_change"])
@pytest.mark.parametrize("run_automations", [False, True])
def test_lookup_modes_and_explicit_rebuild(mode: str, *, run_automations: bool) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        fields = cast("dict[str, object]", documents[1]["fields"])
        fields["projectName"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "project.name", "mode": mode}},
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        first = await writer.create("CalcProject", {"name": "First"})
        second = await writer.create("CalcProject", {"name": "Second"})
        item = await writer.create("CalcItem", {"name": "Item"})
        item = await set_test_project(harness, admin.id, item, first)
        assert item.values["projectName"] == "First"
        current = await reader.get("CalcProject", first.id)
        await writer.update(
            "CalcProject", first.id, current.version, {"name": "Changed"}
        )
        assert (await reader.get("CalcItem", item.id)).values["projectName"] == (
            "Changed" if mode == "sync" else "First"
        )
        item = await set_test_project(harness, admin.id, item, second)
        assert item.values["projectName"] == (
            "First" if mode == "copy_once" else "Second"
        )
        if mode == "copy_once":
            workflows = await harness.container.get(WorkflowAdministration)
            workflow_id = uuid4()
            definition: dict[str, object] = {
                "name": "Recalculation",
                "trigger": {
                    "kind": "update",
                    "object_key": "CalcItem",
                    "config": {"event": {"fields": ["projectName"]}},
                },
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {"id": "end", "kind": "end", "label": "End"},
                    ],
                    "edges": [{"source": "start", "target": "end"}],
                },
            }
            await workflows.save(admin.id, workflow_id, 0, "Recalculation", definition)
            await workflows.publish(admin.id, workflow_id, 1)
        service = await harness.container.get(CalculationRebuildActions)
        queued = await service.enqueue_calculation(
            admin.id,
            "CalcItem",
            "projectName",
            run_automations=run_automations,
            idempotency_key=str(uuid4()),
        )
        assert queued.job.context.suppress_automation is not run_automations
        result = await next_job((await harness.container.get(WorkerHost)).once)
        assert result.job_id == queued.job.id
        repository = await harness.container.get(IJobRepository)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        stored = await uow.execute(lambda: repository.get(queued.job.id))
        assert stored.status == "succeeded", stored.failure_code
        assert stored.processed == stored.total == 1
        assert (await reader.get("CalcItem", item.id)).values["projectName"] == "Second"
        async with harness.database.engine.connect() as connection:
            reasons = tuple(
                (
                    await connection.execute(
                        select(events.c.suppression_reason).where(
                            events.c.context_json.contains(
                                str(queued.job.context.correlation_id)
                            )
                        )
                    )
                ).scalars()
            )
        if mode == "copy_once":
            async with harness.database.engine.connect() as connection:
                count = await connection.scalar(
                    select(func.count())
                    .select_from(jobs)
                    .where(jobs.c.handler == "workflow.event")
                )
                assert count == (1 if run_automations else 0)
        assert reasons
        if not run_automations:
            assert all(reason is not None for reason in reasons)
        item = await set_test_project(harness, admin.id, item, None)
        assert item.values["projectName"] == ("Second" if mode == "copy_once" else None)

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    ("kind", "initial", "later"),
    [
        ("boolean", False, True),
        ("integer", 0, 12),
        ("short_text", "", "later"),
        ("short_text", None, "later"),
    ],
)
def test_copy_once_distinguishes_empty_result_from_not_copied(
    kind: str, initial: object, later: object
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        cast("dict[str, object]", documents[0]["fields"])["source"] = {"type": kind}
        cast("dict[str, object]", documents[1]["fields"])["projectName"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "project.source", "mode": "copy_once"}},
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        source = await writer.create(
            "CalcProject", {"name": "Source", "source": initial}
        )
        item = await writer.create("CalcItem", {"name": "Item"})
        item = await set_test_project(harness, admin.id, item, source)
        expected = item.values["projectName"]
        current = await reader.get("CalcProject", source.id)
        await writer.update(
            "CalcProject", source.id, current.version, {"source": later}
        )
        assert (await reader.get("CalcItem", item.id)).values["projectName"] == expected
        assert expected == initial or (initial == "" and expected is None)

    run_identity_scenario(scenario)


def test_copy_mode_switch_freezes_value_and_rebuild_resumes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(rebuild, "BATCH_SIZE", 2)

    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        documents = relation_documents()
        fields = cast("dict[str, object]", documents[1]["fields"])
        fields["projectName"] = {
            "type": "lookup",
            "config": {"calculation": {"path": "project.name", "mode": "copy_once"}},
        }
        await apply_test_definitions(harness, documents)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        project = await writer.create("CalcProject", {"name": "Original"})
        items: list[RecordResult] = []
        for i in range(5):
            item = await writer.create("CalcItem", {"name": str(i)})
            items.append(await set_test_project(harness, admin.id, item, project))
        current = await reader.get("CalcProject", project.id)
        await writer.update("CalcProject", project.id, current.version, {"name": "New"})
        fields["projectName"] = {
            "type": "lookup",
            "config": {
                "calculation": {
                    "path": "project.name",
                    "mode": "copy_on_relation_change",
                }
            },
        }
        await apply_test_definitions(harness, documents)
        for item in items:
            assert (await reader.get("CalcItem", item.id)).values[
                "projectName"
            ] == "Original"
        service = await harness.container.get(CalculationRebuildActions)
        queued = await service.enqueue_calculation(
            admin.id,
            "CalcItem",
            "projectName",
            run_automations=False,
            idempotency_key=str(uuid4()),
        )
        assert (
            await next_job((await harness.container.get(WorkerHost)).once)
        ).status == "queued"
        repository = await harness.container.get(IJobRepository)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        checkpoint = await raw.execute(lambda: repository.get(queued.job.id))
        assert checkpoint.processed == rebuild.BATCH_SIZE
        administration = await harness.container.get(JobAdministration)
        cancelled = await administration.cancel(
            admin.id, queued.job.id, checkpoint.version
        )
        assert cancelled.processed == checkpoint.processed
        retried = await administration.retry(admin.id, queued.job.id, cancelled.version)
        assert retried.context.suppress_automation
        assert retried.processed == checkpoint.processed
        # A fresh process/container continues the durable payload, not local memory.
        other = create_container(harness.settings)
        try:
            host = await other.get(WorkerHost)
            assert (await next_job(host.once)).status == "queued"
            assert (await next_job(host.once)).status == "succeeded"
        finally:
            await other.close()
        final = await raw.execute(lambda: repository.get(queued.job.id))
        assert final.processed == final.total == len(items)
        assert final.context.suppress_automation
        for item in items:
            result = await reader.get("CalcItem", item.id)
            assert result.values["projectName"] == "New"
            assert result.version == item.version + 1

    run_identity_scenario(scenario)
