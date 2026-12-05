"""A flush memo is isolated across tasks, failures and later transactions."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import UTC, datetime
from typing import TYPE_CHECKING
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_event_visibility import (
    event_visibility_scope,
    require_record_event_visibility,
)
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.changes import Change
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.errors import JournalLimitError
from mp_crm.core.execution.i_event_deliveries import MAX_DELIVERIES
from mp_crm.core.execution.models import JobRequest
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.core.integrations.event_deliveries import IntegrationEventDeliveries
from mp_crm.core.integrations.event_projection import IntegrationEventProjection
from mp_crm.core.integrations.i_subscription_repository import ISubscriptionRepository
from mp_crm.core.integrations.models import EventSubscription
from mp_crm.core.workflows.event_conditions import WorkflowEventConditions
from mp_crm.core.workflows.event_deliveries import WorkflowEventDeliveries
from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.records.lifecycle import retention_operation
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.graph import RelationGraph
from tests.execution_support import OBJECT, ExpectedRollbackError, context, setup
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import OLD_ARCHIVE_DATE, set_trash_date
from tests.test_relation_collection_scaling_postgres import ANCHOR, TARGET, seed
from tests.test_workflow_authority_postgres import author_rules, capability_author
from tests.test_workflow_subscription_selector_postgres import published_definition

if TYPE_CHECKING:
    from mp_crm.relations.models import RelationDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
TWO_FLUSHES = 2


def test_visibility_memo_is_flush_local_and_failure_does_not_leak_success() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, row = await setup(harness)
        authorization = await harness.container.get(RecordAuthorization)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)
        event = {"type": "record.update", "objectKey": OBJECT, "recordId": str(row.id)}

        async def visible() -> None:
            await require_record_event_visibility(
                authorization, reader, admin.id, event, {}, ()
            )

        with patch.object(reader, "count", wraps=reader.count) as reads:
            with event_visibility_scope():

                async def repeated() -> None:
                    for _ in range(10):
                        await visible()

                await uow.execute(repeated, read=True)
            assert reads.call_count == 1
            with event_visibility_scope():
                await uow.execute(visible, read=True)
            assert reads.call_count == TWO_FLUSHES

        async def abort() -> None:
            await visible()
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError), event_visibility_scope():
            await uow.execute(abort)
        with (
            patch.object(reader, "count", return_value=0),
            pytest.raises(AccessDeniedError),
        ):
            await uow.execute(visible, read=True)

    run_identity_scenario(scenario)


def test_retention_witness_cannot_be_reused_with_forged_principal_or_correlation() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, _ = await setup(harness)
        author, role = await capability_author(harness, admin.id)
        fixture = await seed(harness, 1, 1, 2, owner=author.id)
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
        record_id = fixture.anchors[0]
        writer = await harness.container.get(RecordWriter)
        await writer.delete(ANCHOR, record_id, 1)
        await set_trash_date(harness, record_id, OLD_ARCHIVE_DATE)
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, ANCHOR
            )
        operation_id = retention_operation(definition.id, record_id, OLD_ARCHIVE_DATE)
        trusted = ExecutionContext(
            SYSTEM_USER_ID, SYSTEM_USER_ID, operation_id, origin="maintenance"
        )
        declared = RelationGraph.declared

        def owner_first(graph: RelationGraph) -> tuple[RelationDefinition, ...]:
            return tuple(
                sorted(
                    declared(graph),
                    key=lambda item: (
                        not (
                            item.source.id == definition.id
                            and item.spec.source_field == "owner"
                        )
                    ),
                )
            )

        with (
            patch.object(RelationGraph, "declared", new=owner_first),
            execution_context(trusted),
        ):
            assert (
                await writer.drain_expired(ANCHOR, record_id, edge_limit=1)
            ).removed == 1
        conditions = await harness.container.get(WorkflowEventConditions)
        payload: dict[str, object] = {
            "type": "record.purge",
            "objectKey": ANCHOR,
            "recordId": str(record_id),
        }
        change = Change("record.purge", ANCHOR, record_id, "{}", trusted)

        async def matches(selected: Change) -> bool:
            return await conditions.matches_maintenance(
                selected, EventSettings(), author.id, payload, ({}, [])
            )

        assert await uow.execute(lambda: matches(change), read=True)
        for forged in (
            replace(trusted, correlation_id=uuid4()),
            replace(trusted, actor_user_id=author.id, effective_user_id=author.id),
        ):
            assert not await uow.execute(
                lambda selected=forged: matches(replace(change, context=selected)),
                read=True,
            )

    run_identity_scenario(scenario)


def test_concurrent_visibility_scopes_cannot_replace_or_borrow_each_other() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, row = await setup(harness)
        authorization = await harness.container.get(RecordAuthorization)
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)
        event = {"type": "record.update", "objectKey": OBJECT, "recordId": str(row.id)}
        first, second, checked = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def visible() -> None:
            await require_record_event_visibility(
                authorization, reader, admin.id, event, {}, ()
            )

        async def positive() -> None:
            async def operation() -> None:
                with event_visibility_scope():
                    await visible()
                    first.set()
                    await second.wait()
                    await visible()
                    checked.set()

            await uow.execute(operation, read=True)

        async def negative() -> None:
            await first.wait()
            with patch.object(reader, "count", return_value=0):
                with event_visibility_scope(), pytest.raises(AccessDeniedError):
                    await uow.execute(visible, read=True)
                second.set()
                await checked.wait()

        with execution_context(context(admin.id)):
            await asyncio.gather(positive(), negative())

    run_identity_scenario(scenario)


@pytest.mark.parametrize("lane", ["workflow", "integration"])
def test_single_change_rejects_delivery_1001_before_allocating_request(
    lane: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, row = await setup(harness)
        change = Change("record.update", OBJECT, row.id, "{}", context(admin.id))
        payload: dict[str, object] = {
            "type": "record.update",
            "eventId": str(uuid4()),
            "objectKey": OBJECT,
            "recordId": str(row.id),
        }
        if lane == "workflow":
            repository = await harness.container.get(IWorkflowExecutionRepository)
            conditions = await harness.container.get(WorkflowEventConditions)
            resolver = await harness.container.get(WorkflowEventDeliveries)
            definition = published_definition(OBJECT)
            versions = tuple(
                PublishedWorkflow(uuid4(), uuid4(), definition)
                for _ in range(MAX_DELIVERIES + 1)
            )
            with (
                patch.object(repository, "published_matching", return_value=versions),
                patch.object(conditions, "matches", return_value=True),
                patch(
                    "mp_crm.core.workflows.event_deliveries.JobRequest",
                    wraps=JobRequest,
                ) as allocate,
                pytest.raises(JournalLimitError),
            ):
                await resolver.resolve(change, payload)
            assert allocate.call_count == MAX_DELIVERIES
        else:
            repository = await harness.container.get(ISubscriptionRepository)
            projection = await harness.container.get(IntegrationEventProjection)
            resolver = await harness.container.get(IntegrationEventDeliveries)
            prototype = EventSubscription(
                uuid4(),
                admin.id,
                OBJECT,
                ("record.update",),
                "https://example.test/hook",
                b"test ciphertext",
                datetime.now(UTC),
            )
            subscriptions = tuple(
                replace(prototype, id=uuid4()) for _ in range(MAX_DELIVERIES + 1)
            )
            with (
                patch.object(repository, "matching", return_value=subscriptions),
                patch.object(projection, "visibility_proof", return_value=({}, [])),
                patch.object(projection, "project", return_value=payload),
                patch(
                    "mp_crm.core.integrations.event_deliveries.JobRequest",
                    wraps=JobRequest,
                ) as allocate,
                pytest.raises(JournalLimitError),
            ):
                await resolver.resolve(change, payload)
            assert allocate.call_count == MAX_DELIVERIES

    run_identity_scenario(scenario)
