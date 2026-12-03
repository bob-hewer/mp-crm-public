"""Workflow readers overlap; commands retain the exclusive calculation fence."""

from __future__ import annotations

import asyncio
import json
from time import perf_counter
from typing import TYPE_CHECKING, Literal
from uuid import UUID, uuid4

import pytest

from mp_crm.core.execution.audit_reader import AuditReader
from mp_crm.core.execution.job_administration import JobAdministration
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.calculations.locking import lock_calculations
from tests.execution_support import setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_runtime_postgres import definition, publish

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
Method = Literal[
    "get",
    "page",
    "invoke",
    "control",
    "audit_page",
    "job_get",
    "job_list",
    "job_attempts",
    "workflow_get",
    "workflow_list",
    "action_list",
    "job_cancel",
    "workflow_save",
]
WRITES = {"invoke", "control", "job_cancel", "workflow_save"}


@pytest.mark.parametrize(
    "method",
    [
        "get",
        "page",
        "invoke",
        "control",
        "audit_page",
        "job_get",
        "job_list",
        "job_attempts",
        "workflow_get",
        "workflow_list",
        "action_list",
        "job_cancel",
        "workflow_save",
    ],
)
def test_workflow_execution_calculation_fence(method: Method) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        workflow_id = await publish(harness, actor.id)
        service = await harness.container.get(WorkflowExecutions)
        run = await service.invoke(actor.id, workflow_id, "initial", {"name": "First"})

        audit = await harness.container.get(AuditReader)
        jobs = await harness.container.get(JobAdministration)
        workflows = await harness.container.get(WorkflowAdministration)
        assert run.job_id is not None
        job = await jobs.get(actor.id, run.job_id)
        operations: dict[Method, Callable[[UUID], Awaitable[object]]] = {
            "get": lambda actor_id: service.get(actor_id, run.id),
            "page": lambda actor_id: service.page(actor_id, workflow_id),
            "invoke": lambda actor_id: service.invoke(
                actor_id, workflow_id, "another", {"name": "Second"}
            ),
            "control": lambda actor_id: service.control(
                actor_id, run.id, run.revision, retry=False
            ),
            "audit_page": audit.page,
            "job_get": lambda actor_id: jobs.get(actor_id, job.id),
            "job_list": jobs.list,
            "job_attempts": lambda actor_id: jobs.attempts(actor_id, job.id),
            "workflow_get": lambda actor_id: workflows.get(actor_id, workflow_id),
            "workflow_list": workflows.list,
            "action_list": workflows.list_actions,
            "job_cancel": lambda actor_id: jobs.cancel(actor_id, job.id, job.version),
            "workflow_save": lambda actor_id: workflows.save(
                actor_id, workflow_id, 2, "Edited", definition()
            ),
        }
        operation = operations[method]
        previous = await operation(actor.id) if method not in WRITES else None

        started = perf_counter()
        blocked = False
        async with harness.database.engine.begin() as holder:
            await lock_calculations(holder, shared=True)
            task = asyncio.ensure_future(operation(actor.id))
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=0.5)
            except TimeoutError:
                blocked = True
        result = await task
        print(  # noqa: T201 - focused lock-contention baseline for DB-10
            json.dumps(
                {
                    "method": method,
                    "heldSharedFenceBlocked": blocked,
                    "elapsedMs": round((perf_counter() - started) * 1000, 2),
                }
            )
        )
        assert blocked is (method in WRITES)
        if method not in WRITES:
            assert result == previous
            with pytest.raises(IdentityAccessDeniedError):
                await operation(uuid4())

    run_identity_scenario(scenario)
