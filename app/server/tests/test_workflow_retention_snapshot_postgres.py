"""Retention event snapshots use existing private proof after owner edges drain."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import select

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_event_visibility import DeletedVisibility
from mp_crm.core.access.relation_values import AuthorizedRelationValues
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.record_outputs import WorkflowRecordOutputs
from mp_crm.orm.execution.tables import jobs
from mp_crm.records.errors import RecordNotFoundError
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import LEASE, WorkerHost
from mp_crm.workers.record_trash_cleanup import RecordTrashCleanupWorker
from mp_crm.workers.record_trash_purge import TRASH_PURGE_HANDLER
from tests.execution_support import setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import (
    OLD_ARCHIVE_DATE,
    drain_trash,
    set_trash_date,
)
from tests.test_relation_collection_scaling_postgres import ANCHOR, FIELDS, TARGET, seed
from tests.test_workflow_authority_postgres import (
    author_rules,
    capability_author,
    publish,
)
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_retention_unlink_captures_proven_trash_and_survives_final_purge() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        author, role = await capability_author(harness, admin.id)
        fixture = await seed(harness, 1, 1, 1, owner=author.id)
        await (await harness.container.get(VirtualIdentities)).ensure_system()
        uow = await harness.container.get(IUnitOfWork)
        policies = await harness.container.get(IAccessRepository)
        await (await harness.container.get(RolePolicies)).replace(
            admin.id,
            role,
            await uow.execute(policies.revision),
            (
                *author_rules(),
                Permission(ANCHOR, "read", "own"),
                Permission(TARGET, "read", "all"),
            ),
        )
        workflow = await publish(
            harness,
            author.id,
            {
                "name": "Frozen retention source",
                "trigger": {
                    "kind": "unrelate",
                    "object_key": ANCHOR,
                    "config": {"event": {"relation_key": FIELDS[0]}},
                },
                "graph": {
                    "nodes": [
                        {"id": "start", "kind": "trigger", "label": "Start"},
                        {
                            "id": "end",
                            "kind": "end",
                            "label": "End",
                            "config": {
                                "result": {
                                    "name": {"$expr": "trigger.name"},
                                    "links": {"$expr": f"trigger.{FIELDS[0]}"},
                                },
                            },
                        },
                    ],
                    "edges": [{"source": "start", "target": "end"}],
                },
            },
        )
        anchor = fixture.anchors[0]
        await (await harness.container.get(RecordWriter)).delete(
            ANCHOR, anchor, 1, actor_id=admin.id
        )
        await set_trash_date(harness, anchor, OLD_ARCHIVE_DATE)
        await (await harness.container.get(RecordTrashCleanupWorker)).once()
        repository = await harness.container.get(IJobRepository)
        claim = await uow.execute(
            lambda: repository.claim((TRASH_PURGE_HANDLER,), uuid4(), LEASE)
        )
        assert claim is not None
        worker = await harness.container.get(WorkerHost)
        result = await worker.execute_claim(claim)
        assert result.status == "queued", (
            result,
            await uow.execute(lambda: repository.attempts(claim.job.id)),
        )
        async with harness.database.engine.connect() as connection:
            encoded = (
                await connection.execute(
                    select(jobs.c.payload_json).where(
                        jobs.c.handler == "workflow.event"
                    )
                )
            ).scalar_one()
        payload = json.loads(encoded)
        assert payload["record"]["values"] == {
            "name": "ScalingAnchor 0000",
            FIELDS[0]: [],
        }
        proof = tuple(
            DeletedVisibility.model_validate(item)
            for item in payload["deletedVisibility"]
        )
        assert proof
        outputs = await harness.container.get(WorkflowRecordOutputs)
        relations = await harness.container.get(AuthorizedRelationValues)
        # The normal live-row owner predicate no longer authorizes this anchor.
        with pytest.raises(RecordNotFoundError):
            await uow.execute(
                lambda: outputs.current(author.id, ANCHOR, anchor), read=True
            )
        with pytest.raises(RecordNotFoundError):
            await uow.execute(
                lambda: relations.field_value(
                    author.id, ANCHOR, anchor, FIELDS[0], trash=True
                ),
                read=True,
            )
        with pytest.raises(AccessDeniedError):
            await uow.execute(
                lambda: outputs.current(
                    author.id, ANCHOR, anchor, deleted_visibility=()
                ),
                read=True,
            )
        with pytest.raises(AccessDeniedError):
            await uow.execute(
                lambda: relations.field_value(
                    author.id,
                    ANCHOR,
                    anchor,
                    FIELDS[0],
                    trash=True,
                    deleted_visibility=(),
                ),
                read=True,
            )
        assert (
            await uow.execute(
                lambda: outputs.current(
                    author.id,
                    ANCHOR,
                    anchor,
                    frozenset({"name", FIELDS[0]}),
                    deleted_visibility=proof,
                ),
                read=True,
            )
        )["values"] == payload["record"]["values"]
        await drain_trash(harness.container)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(identity_table.c.id).where(identity_table.c.id == anchor)
                )
                is None
            )
        await finish(harness.container)
        executions = await harness.container.get(WorkflowExecutions)
        [run] = await executions.page(author.id, workflow)
        result = await executions.get(author.id, UUID(str(run["id"])))
        assert result["status"] == "succeeded"
        assert result["result"] == {"name": "ScalingAnchor 0000", "links": []}

    run_identity_scenario(scenario)
