"""Real PostgreSQL event outbox atomicity, retry, cancellation and ACL acceptance."""

from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import timedelta
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import func, select, update
from sqlalchemy.schema import DropTable

from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import (
    RecordPatch,
    RecordVersionChange,
)
from mp_crm.core.contracts import InactiveUnitOfWorkError, IUnitOfWork
from mp_crm.core.execution.context import execution_context, mutation_context
from mp_crm.core.execution.errors import ExecutionConflictError, RetryableJobError
from mp_crm.core.integrations.event_projection import IntegrationEventProjection
from mp_crm.core.integrations.i_subscription_repository import ISubscriptionRepository
from mp_crm.core.integrations.models import WEBHOOK_HANDLER, SubscriptionCreate
from mp_crm.core.integrations.subscriptions import EventSubscriptions
from mp_crm.core.integrations.webhooks import IIntegrationSecretCipher
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.orm.integrations.tables import subscriptions as subscription_table
from mp_crm.workers.integration_webhook import IntegrationWebhookWorker
from mp_crm.workers.ports import WorkerPorts
from tests.execution_support import (
    ALREADY_DUE,
    OBJECT,
    ExpectedRollbackError,
    backdate_immediate_jobs,
    context,
    next_job,
    setup,
)
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import (
    OLD_ARCHIVE_DATE,
    cleanup_trash,
    set_trash_date,
)

if TYPE_CHECKING:
    from mp_crm.core.integrations.webhooks import WebhookDelivery
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EXPECTED_MUTATION_EVENTS = 5
EXPECTED_RECOVERY_ATTEMPTS = 3


def command(*events: str) -> SubscriptionCreate:
    return SubscriptionCreate(
        objectKey=OBJECT,
        eventTypes=list(events),
        webhookUrl="https://example.test/n8n",
        secret="a" * 64,
    )


async def queued(harness: IdentityHarness) -> list[dict[str, object]]:
    async with harness.database.engine.connect() as connection:
        rows = (
            await connection.execute(
                select(jobs)
                .where(jobs.c.handler == WEBHOOK_HANDLER.name)
                .order_by(jobs.c.created_at)
            )
        ).mappings()
        return [dict(row) for row in rows]


async def webhook_worker(
    harness: IdentityHarness, transport: Transport
) -> IntegrationWebhookWorker:
    return IntegrationWebhookWorker(
        await harness.container.get(WorkerPorts),
        await harness.container.get(ISubscriptionRepository),
        await harness.container.get(IntegrationEventProjection),
        transport,
        await harness.container.get(IIntegrationSecretCipher),
    )


class Transport:
    def __init__(self, ports: WorkerPorts) -> None:
        self.ports = ports
        self.deliveries: list[WebhookDelivery] = []
        self.retry = False
        self.hold = False
        self.started = asyncio.Event()

    async def send(self, delivery: WebhookDelivery) -> None:
        with pytest.raises(InactiveUnitOfWorkError):
            _ = self.ports.transactions.session
        self.deliveries.append(delivery)
        self.started.set()
        if self.retry:
            self.retry = False
            raise RetryableJobError
        if self.hold:
            await asyncio.Event().wait()


def test_healthy_recipient_passes_ten_blocked_deliveries() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        subscriptions = await harness.container.get(EventSubscriptions)
        await subscriptions.create(admin.id, command("record.update"), "slow")
        commands = await harness.container.get(AuthorizedRecordCommands)
        for index in range(10):
            with execution_context(context(admin.id)):
                item = await commands.update(
                    admin.id,
                    OBJECT,
                    item.id,
                    RecordPatch(
                        item.version, item.model_revision, {"name": f"Slow {index}"}
                    ),
                )
        await backdate_immediate_jobs(harness.database, WEBHOOK_HANDLER)
        await subscriptions.create(
            admin.id,
            command("record.update").model_copy(
                update={"webhook_url": "https://healthy.test/n8n"}
            ),
            "healthy",
        )
        with execution_context(context(admin.id)):
            await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"name": "Healthy"}),
            )
        await backdate_immediate_jobs(
            harness.database, WEBHOOK_HANDLER, ALREADY_DUE + timedelta(seconds=1)
        )
        ports = await harness.container.get(WorkerPorts)
        received = asyncio.Event()

        class HeldTransport(Transport):
            async def send(self, delivery: WebhookDelivery) -> None:
                with pytest.raises(InactiveUnitOfWorkError):
                    _ = self.ports.transactions.session
                self.deliveries.append(delivery)
                if "healthy.test" in delivery.webhook_url:
                    received.set()
                    return
                self.started.set()
                await asyncio.Event().wait()

        transport = HeldTransport(ports)
        worker = await webhook_worker(harness, transport)
        active = [asyncio.create_task(worker.once()) for _ in range(4)]
        try:
            await asyncio.wait_for(received.wait(), 2)
            assert transport.started.is_set()
            assert {value.webhook_url for value in transport.deliveries} == {
                "https://example.test/n8n",
                "https://healthy.test/n8n",
            }
            assert len(transport.deliveries) == len(
                {value.webhook_url for value in transport.deliveries}
            )
        finally:
            for task in active:
                task.cancel()
            await asyncio.gather(*active, return_exceptions=True)
        # Cancelled I/O keeps a committed lease; no immediate duplicate send.
        assert (await worker.once()).status == "idle"

    run_identity_scenario(scenario)


def test_outbox_rolls_back_and_create_retry_is_owner_idempotent() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        subscriptions = await harness.container.get(EventSubscriptions)
        created, concurrent = await asyncio.gather(
            subscriptions.create(admin.id, command("record.update"), "stable"),
            subscriptions.create(admin.id, command("record.update"), "stable"),
        )
        assert concurrent.id == created.id
        assert (
            await subscriptions.create(admin.id, command("record.update"), "stable")
        ).id == created.id
        with pytest.raises(ExecutionConflictError):
            await subscriptions.create(admin.id, command("record.create"), "stable")
        assert len(await subscriptions.list(admin.id)) == 1
        commands = await harness.container.get(AuthorizedRecordCommands)
        uow = await harness.container.get(IUnitOfWork)

        async def rollback() -> None:
            await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"name": "Rollback"}),
            )
            raise ExpectedRollbackError

        with execution_context(context(admin.id)), pytest.raises(ExpectedRollbackError):
            await uow.execute(rollback)
        assert await queued(harness) == []
        with execution_context(context(admin.id)):
            await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"name": "Committed"}),
            )
        rows = await queued(harness)
        assert len(rows) == 1
        assert "a" * 64 not in str(rows)
        await backdate_immediate_jobs(harness.database, WEBHOOK_HANDLER)
        transport = Transport(await harness.container.get(WorkerPorts))
        worker = await webhook_worker(harness, transport)
        results = await asyncio.gather(worker.once(), worker.once())
        assert sorted(result.status for result in results) == ["idle", "succeeded"]
        assert len(transport.deliveries) == 1

    run_identity_scenario(scenario)


def test_external_events_include_trash_restore_purge_and_flags_are_independent() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        subscriptions = await harness.container.get(EventSubscriptions)
        await subscriptions.create(
            admin.id,
            command(
                "record.create",
                "record.update",
                "record.archive",
                "record.restore",
                "record.delete",
                "record.purge",
            ),
        )
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(
            replace(context(admin.id), origin="workflow", suppress_automation=True)
        ):
            item = await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"name": "Workflow"}),
            )
        assert len(await queued(harness)) == 1
        with (
            execution_context(context(admin.id)),
            mutation_context(ignore_n8n_trigger=True),
        ):
            item = await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"name": "No n8n"}),
            )
        with (
            execution_context(context(admin.id)),
            mutation_context(ignore_workflows=True),
        ):
            item = await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(
                    item.version, item.model_revision, {"name": "No automation"}
                ),
            )
        assert len(await queued(harness)) == 1
        with execution_context(context(admin.id)):
            item = await commands.archive(
                admin.id,
                OBJECT,
                item.id,
                RecordVersionChange(item.version, item.model_revision),
            )
            item = await commands.restore(
                admin.id,
                OBJECT,
                item.id,
                RecordVersionChange(item.version, item.model_revision),
            )
            await commands.delete(
                admin.id,
                OBJECT,
                item.id,
                RecordVersionChange(item.version, item.model_revision),
            )
        await set_trash_date(harness, item.id, OLD_ARCHIVE_DATE)
        await cleanup_trash(harness)
        rows = await queued(harness)
        assert len(rows) == EXPECTED_MUTATION_EVENTS
        transport = Transport(await harness.container.get(WorkerPorts))
        worker = await webhook_worker(harness, transport)
        # Prior events are revoked after physical purge; only the purge occurrence
        # carries its authorized pre-purge identity witness.
        statuses = [(await next_job(worker.once)).status for _ in rows]
        assert statuses == ["failed", "failed", "failed", "failed", "succeeded"]
        assert {str(delivery.event["type"]) for delivery in transport.deliveries} == {
            "record.purge",
        }

    run_identity_scenario(scenario)


def test_legacy_archive_subscription_receives_explicit_safe_trash_alias() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        subscriptions = await harness.container.get(EventSubscriptions)
        await subscriptions.create(admin.id, command("record.archive"))
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(context(admin.id)):
            await commands.delete(
                admin.id,
                OBJECT,
                item.id,
                RecordVersionChange(item.version, item.model_revision),
            )
        transport = Transport(await harness.container.get(WorkerPorts))
        worker = await webhook_worker(harness, transport)
        assert (await next_job(worker.once)).status == "succeeded"
        assert (await worker.once()).status == "idle"
        assert len(transport.deliveries) == 1
        event = transport.deliveries[0].event
        assert event["type"] == "record.archive"
        assert event["canonicalType"] == "record.delete"
        assert event["lifecycle"] == "trash"
        assert "values" not in event

    run_identity_scenario(scenario)


def test_http_retry_and_cancelled_attempt_recover_with_same_event_id() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        subscriptions = await harness.container.get(EventSubscriptions)
        await subscriptions.create(admin.id, command("record.update"))
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(context(admin.id)):
            item = await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"name": "Retry"}),
            )
        transport = Transport(await harness.container.get(WorkerPorts))
        worker = await webhook_worker(harness, transport)
        transport.retry = True
        assert (await next_job(worker.once)).status == "queued"
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs)
                .where(jobs.c.handler == WEBHOOK_HANDLER.name)
                .values(run_at=jobs.c.created_at)
            )
        transport.hold = True
        transport.started.clear()
        task = asyncio.create_task(next_job(worker.once))
        await transport.started.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert (await queued(harness))[0]["status"] == "running"
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(jobs)
                .where(jobs.c.handler == WEBHOOK_HANDLER.name)
                .values(leased_until=func.now())
            )
        transport.hold = False
        assert (await next_job(worker.once)).status == "succeeded"
        assert len(transport.deliveries) == EXPECTED_RECOVERY_ATTEMPTS
        assert (
            len({str(delivery.event["eventId"]) for delivery in transport.deliveries})
            == 1
        )

    run_identity_scenario(scenario)


def test_existing_install_upgrade_adds_event_storage_without_replacing_records() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        async with harness.database.engine.begin() as connection:
            await connection.execute(DropTable(subscription_table))
        schema = await harness.container.get(IdentitySchema)
        async with harness.database.engine.begin() as connection:
            await schema.upgrade_registry_storage(connection)
        async with harness.database.engine.begin() as connection:
            await schema.upgrade_registry_storage(connection)
        service = await harness.container.get(EventSubscriptions)
        await service.create(admin.id, command("record.update"))
        commands = await harness.container.get(AuthorizedRecordCommands)
        with execution_context(context(admin.id)):
            await commands.update(
                admin.id,
                OBJECT,
                item.id,
                RecordPatch(item.version, item.model_revision, {"name": "Upgraded"}),
            )
        assert len(await queued(harness)) == 1

    run_identity_scenario(scenario)
