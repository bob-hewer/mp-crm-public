"""Real transactional notifications on disposable PostgreSQL connections."""

from __future__ import annotations

import asyncio
import os
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.execution.changes import Change
from mp_crm.core.execution.live_receipts import (
    collect_live_receipts,
    response_live_receipt,
)
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions, set_test_project
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

import pytest
from sqlalchemy.ext.asyncio import create_async_engine

from mp_crm.core.presentation.live_updates import LiveUpdateHub, parse_record_scopes
from mp_crm.orm.live_updates import listen_changes, notify_changes
from tests.test_live_updates import change

pytestmark = pytest.mark.integration


def test_committed_changes_reach_other_hosts_but_rollback_and_reads_do_not() -> None:
    url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires disposable PostgreSQL")

    async def scenario() -> None:
        assert url is not None
        engine = create_async_engine(url)
        hubs = [LiveUpdateHub(), LiveUpdateHub()]
        subscriptions = [hub.subscribe() for hub in hubs]
        listeners = [asyncio.create_task(listen_changes(url, hub)) for hub in hubs]
        try:
            for subscription in subscriptions:
                assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                    "type"
                ] == "resync"
            async with engine.connect() as connection:
                transaction = await connection.begin()
                await notify_changes(
                    connection, (change("record.update"), change("relation.link"))
                )
                await asyncio.sleep(0.05)
                assert all(subscription.queue.empty() for subscription in subscriptions)
                await transaction.commit()
                for subscription in subscriptions:
                    assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                        "type"
                    ] == "records.changed"
                    assert subscription.queue.empty()
                transaction = await connection.begin()
                await notify_changes(connection, (change("record.update"),))
                await transaction.rollback()
                async with connection.begin():
                    await notify_changes(connection, (change("record.read"),))
                await asyncio.sleep(0.1)
                assert all(subscription.queue.empty() for subscription in subscriptions)
            listeners[0].cancel()
            await asyncio.gather(listeners[0], return_exceptions=True)
            listeners[0] = asyncio.create_task(listen_changes(url, hubs[0]))
            assert (await asyncio.wait_for(subscriptions[0].queue.get(), 5))[
                "type"
            ] == "resync"
        finally:
            for listener in listeners:
                listener.cancel()
            await asyncio.gather(*listeners, return_exceptions=True)
            await engine.dispose()

    asyncio.run(scenario())


def test_listener_reconnect_resyncs_commit_missed_while_disconnected() -> None:
    url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires disposable PostgreSQL")

    async def scenario() -> None:
        assert url is not None
        engine = create_async_engine(url)
        hub = LiveUpdateHub()
        subscription = hub.subscribe()
        listener = asyncio.create_task(listen_changes(url, hub))
        try:
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "type"
            ] == "resync"
            listener.cancel()
            await asyncio.gather(listener, return_exceptions=True)
            async with engine.begin() as connection:
                await notify_changes(connection, (change("record.update"),))
            assert subscription.queue.empty()
            listener = asyncio.create_task(listen_changes(url, hub))
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "type"
            ] == "resync"
            assert subscription.queue.empty()
        finally:
            listener.cancel()
            await asyncio.gather(listener, return_exceptions=True)
            await engine.dispose()

    asyncio.run(scenario())


def test_virtual_dependency_notifies_without_version_change() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        project = await writer.create("CalcProject", {"name": "Old"})
        item = await writer.create(
            "CalcItem", {"name": "Item", "amount": "1.00", "status": "paid"}
        )
        await set_test_project(harness, actor.id, item, project)
        before = await reader.get("CalcItem", item.id)
        project = await reader.get("CalcProject", project.id)
        hub = LiveUpdateHub()
        subscription = hub.subscribe()
        listener = asyncio.create_task(
            listen_changes(harness.settings.database_url.get_secret_value(), hub)
        )
        try:
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "type"
            ] == "resync"
            with collect_live_receipts():
                await writer.update(
                    "CalcProject", project.id, project.version, {"name": "New"}
                )
                receipt = response_live_receipt()
            assert receipt is not None
            after = await reader.get("CalcItem", item.id)
            assert after.version == before.version
            assert after.values["projectName"] == "New"
            async with asyncio.timeout(5):
                while True:
                    message = await subscription.queue.get()
                    scopes = parse_record_scopes(message.get("records"))
                    if scopes is not None and str(item.id) in (
                        scopes.get("CalcItem") or []
                    ):
                        break
            assert message["relations"] == {}
            assert message["commitIds"] == [receipt]
        finally:
            listener.cancel()
            await asyncio.gather(listener, return_exceptions=True)

    run_identity_scenario(scenario)


def test_private_preference_commit_reaches_owner_on_multiple_hosts() -> None:
    url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires disposable PostgreSQL")

    async def scenario() -> None:
        assert url is not None
        actor = "10000000-0000-0000-0000-000000000001"
        hubs = [LiveUpdateHub(), LiveUpdateHub()]
        owners = [hub.subscribe(actor) for hub in hubs]
        stranger = hubs[0].subscribe("10000000-0000-0000-0000-000000000002")
        listeners = [asyncio.create_task(listen_changes(url, hub)) for hub in hubs]
        engine = create_async_engine(url)
        try:
            for subscription in [*owners, stranger]:
                await asyncio.wait_for(subscription.queue.get(), 5)
            entry = change("ui.preferences.update")
            entry = Change(entry.event_type, "User", UUID(actor), "{}", entry.context)
            async with engine.connect() as connection:
                transaction = await connection.begin()
                await notify_changes(connection, (entry,))
                await asyncio.sleep(0.05)
                assert all(subscription.queue.empty() for subscription in owners)
                await transaction.commit()
                for subscription in owners:
                    message = await asyncio.wait_for(subscription.queue.get(), 5)
                    assert message["type"] == "preferences.changed"
                    assert "actorId" not in message
                assert (await asyncio.wait_for(stranger.queue.get(), 5))[
                    "type"
                ] == "operations.changed"
                assert stranger.queue.empty()
        finally:
            for listener in listeners:
                listener.cancel()
            await asyncio.gather(*listeners, return_exceptions=True)
            await engine.dispose()

    asyncio.run(scenario())
