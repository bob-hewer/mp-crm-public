"""Authoritative tuple proofs omit immutable definition payloads after commit."""

from __future__ import annotations

import asyncio
import json
import tracemalloc
from time import perf_counter, process_time
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import select, text, update

from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.orm.workflows import executions
from mp_crm.orm.workflows.executions import (
    WorkflowExecutionRepository,
)
from mp_crm.orm.workflows.executions import (
    published_definition as decode_definition,
)
from mp_crm.orm.workflows.repository import WorkflowRepository
from mp_crm.orm.workflows.tables import (
    published_object_key,
    published_trigger_kind,
    versions,
    workflows,
)
from mp_crm.records.errors import ValueValidationError
from tests.execution_support import ExpectedRollbackError
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_subscription_selector_postgres import (
    published_definition,
    seed_published,
)

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_tuple_proof_commit_rollback_publication_disable_and_corruption() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        key = f"Proof{uuid4().hex}"
        definition = published_definition(key)
        ids = await seed_published(harness, [definition])
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = await harness.container.get(IWorkflowExecutionRepository)
        assert isinstance(repository, WorkflowExecutionRepository)

        async def read() -> tuple[PublishedWorkflow, ...]:
            return await repository.published_matching(key, ("update",))

        async def rollback() -> None:
            await read()
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await raw.execute(rollback)
        with patch.object(
            executions, "published_definition", wraps=decode_definition
        ) as decode:
            first = await raw.execute(read)
            assert decode.call_count == 1
        with patch.object(
            executions, "published_definition", wraps=decode_definition
        ) as decode:
            second = await raw.execute(read)
            assert decode.call_count == 0
        assert second == first
        second[0].definition.trigger.config["changed"] = True
        assert (await raw.execute(read))[0].definition.trigger.config == {}
        writer = WorkflowRepository(raw)
        changed = definition.model_copy(update={"name": "Republished"})
        other = WorkflowExecutionRepository(raw)
        await raw.execute(lambda: other.published_matching(key, ("update",)))

        async def rollback_publication() -> None:
            await writer.publish(
                first[0].workflow_id, 2, changed.model_dump_json(), changed.checksum()
            )
            assert (await read())[0].definition.name == "Republished"
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await raw.execute(rollback_publication)
        assert (await raw.execute(read))[0].id == first[0].id
        await raw.execute(
            lambda: writer.publish(
                first[0].workflow_id, 2, changed.model_dump_json(), changed.checksum()
            )
        )
        published = await raw.execute(read)
        assert published[0].id != ids[0]
        assert published[0].definition.name == "Republished"
        # An independently warmed owner cannot retain the previous publication.
        assert (
            await raw.execute(lambda: other.published_matching(key, ("update",)))
            == published
        )
        async with harness.database.engine.begin() as connection:
            # Fault injection is confined to this disposable test schema.
            await connection.execute(
                text("ALTER TABLE mp_workflow_version DISABLE TRIGGER USER")
            )
            await connection.execute(
                update(versions)
                .where(versions.c.id == published[0].id)
                .values(definition_json=definition.model_dump_json())
            )
        with pytest.raises(ValueValidationError, match="checksum"):
            await raw.execute(read)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(workflows)
                .where(workflows.c.id == first[0].workflow_id)
                .values(published_version_id=None)
            )
        assert await raw.execute(read) == ()

    run_identity_scenario(scenario)


@pytest.mark.parametrize("count", [0, 1, 10])
def test_complete_selector_path_measurement(count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        key = f"Measure{uuid4().hex}"
        definition = published_definition(key)
        definition.trigger.config["description"] = "definition payload " * 2000
        if count:
            await seed_published(harness, [definition] * count)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = WorkflowExecutionRepository(raw)

        async def baseline() -> tuple[PublishedWorkflow, ...]:
            statement = (
                select(versions)
                .join(workflows, workflows.c.published_version_id == versions.c.id)
                .where(
                    published_object_key == key, published_trigger_kind.in_(("update",))
                )
                .order_by(workflows.c.id)
            )
            rows = (await raw.session.execute(statement)).mappings()
            return tuple(
                PublishedWorkflow(row["id"], row["workflow_id"], decode_definition(row))
                for row in rows
            )

        async def selected() -> tuple[PublishedWorkflow, ...]:
            return await repository.published_matching(key, ("update",))

        measurements: dict[str, float] = {}
        for label, operation in (
            ("cold", selected),
            ("baseline", baseline),
            ("hot", selected),
        ):
            started = perf_counter()
            cpu_started = process_time()
            rounds = 1 if label == "cold" else 40
            for _ in range(rounds):
                assert len(await raw.execute(operation)) == count
            measurements[label] = round((perf_counter() - started) * 1000 / rounds, 3)
            measurements[label + "CpuMs"] = round(
                (process_time() - cpu_started) * 1000 / rounds, 3
            )
        for label, operation in (("baseline", baseline), ("hot", selected)):
            tracemalloc.start()
            await raw.execute(operation)
            measurements[label + "PeakBytes"] = tracemalloc.get_traced_memory()[1]
            tracemalloc.stop()
        with (
            patch.object(executions, "_VERSION_TEMPLATE_SECONDS", 0),
            patch.object(
                executions, "published_definition", wraps=decode_definition
            ) as decode,
        ):
            assert len(await raw.execute(selected)) == count
            assert decode.call_count == count
        print(  # noqa: T201 - measured selector acceptance evidence
            json.dumps(
                {
                    "workflowCount": count,
                    "millisecondsPerSelection": measurements,
                    "definitionCharactersAvoided": count
                    * len(definition.model_dump_json()),
                }
            )
        )

    run_identity_scenario(scenario)


def test_version_cache_bounded_eviction_and_cancel_do_not_change_results() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        key = f"Eviction{uuid4().hex}"
        count = 65
        await seed_published(harness, [published_definition(key)] * count)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = WorkflowExecutionRepository(raw)

        async def read() -> tuple[PublishedWorkflow, ...]:
            return await repository.published_matching(key, ("update",))

        async def cancel() -> None:
            await read()
            raise asyncio.CancelledError

        with pytest.raises(asyncio.CancelledError):
            await raw.execute(cancel)
        with patch.object(
            executions, "published_definition", wraps=decode_definition
        ) as decode:
            first = await raw.execute(read)
            assert decode.call_count == count
        with patch.object(
            executions, "published_definition", wraps=decode_definition
        ) as decode:
            second = await raw.execute(read)
            assert decode.call_count == 1
        assert first == second
        assert len(first) == count

    run_identity_scenario(scenario)
