"""Actual PG commits share receipts with HTTP; rollback and inherited traces do not."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import text
from sqlalchemy.engine import make_url

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.live_receipts import (
    collect_live_receipts,
    response_live_receipt,
)
from mp_crm.core.presentation.live_updates import LiveUpdateHub
from mp_crm.orm.live_updates import listen_changes
from mp_crm.records.writer import RecordWriter
from tests.test_access_postgres import BUSINESS, setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.test_registry_publication_stamp_postgres import document, publish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_http_receipt_matches_notification_and_reads_errors_have_none() -> None:
    async def scenario(client: httpx.AsyncClient, h: IdentityHarness) -> None:
        case = await setup_access_scenario(client, h)
        hub = LiveUpdateHub()
        subscription = hub.subscribe()
        listener = asyncio.create_task(
            listen_changes(h.settings.database_url.get_secret_value(), hub)
        )
        try:
            assert (await asyncio.wait_for(subscription.queue.get(), 5))[
                "reason"
            ] == "listener-connected"
            response = await client.post(
                f"/api/records/{BUSINESS}",
                headers=case.admin_headers,
                json={
                    "modelRevision": case.model_revision,
                    "values": {"name": "Receipt"},
                },
            )
            assert response.is_success, response.text
            receipt = response.headers.get("X-MP-Commit-Ids")
            assert receipt is not None
            frame = await asyncio.wait_for(subscription.queue.get(), 5)
            assert frame["commitIds"] == [receipt]
            record_id = response.json()["id"]
            read = await client.get(f"/api/records/{BUSINESS}/{record_id}")
            assert read.is_success
            assert "X-MP-Commit-Ids" not in read.headers
            rejected = await client.post(
                f"/api/records/{BUSINESS}",
                headers=case.admin_headers,
                json={"modelRevision": "obsolete", "values": {"name": "Rejected"}},
            )
            assert not rejected.is_success
            assert "X-MP-Commit-Ids" not in rejected.headers
        finally:
            listener.cancel()
            await asyncio.gather(listener, return_exceptions=True)

    run_http_scenario(scenario)


def test_separate_commits_inherited_correlation_and_rollback() -> None:
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Receipt"),))
        writer = await h.container.get(RecordWriter)
        uow = await h.container.get(IUnitOfWork)
        with execution_context(ExecutionContext(None, None, uuid4(), origin="worker")):
            with collect_live_receipts():
                await writer.create("Receipt", {"name": "First"})
                first = response_live_receipt()
            with collect_live_receipts():
                await writer.create("Receipt", {"name": "Second"})
                second = response_live_receipt()
            assert first is not None
            assert second is not None
            assert first != second
            with collect_live_receipts():

                async def aborted() -> None:
                    await writer.create("Receipt", {"name": "Rolled back"})
                    message = "rollback fixture"
                    raise ValueError(message)

                with pytest.raises(ValueError, match="rollback fixture"):
                    await uow.execute(aborted)
                assert response_live_receipt() is None

    run_identity_scenario(scenario)


def test_listener_connection_failure_reports_recovery_and_missed_commit_resync() -> (
    None
):
    async def scenario(h: IdentityHarness) -> None:
        await publish(h, (document("Receipt"),))
        name = "live_receipt_probe_" + uuid4().hex
        url = (
            make_url(h.settings.database_url.get_secret_value())
            .update_query_dict({"application_name": name})
            .render_as_string(hide_password=False)
        )
        hub = LiveUpdateHub()
        subscription = hub.subscribe()
        listener = asyncio.create_task(listen_changes(url, hub))
        try:
            first = await asyncio.wait_for(subscription.queue.get(), 5)
            assert first["reason"] == "listener-connected"
            async with h.database.engine.begin() as connection:
                terminated = await connection.scalar(
                    text(
                        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                        "WHERE application_name = :name"
                    ),
                    {"name": name},
                )
                assert terminated is True
            await asyncio.sleep(0.1)
            writer = await h.container.get(RecordWriter)
            await writer.create("Receipt", {"name": "Committed during LISTEN outage"})
            recovered = await asyncio.wait_for(subscription.queue.get(), 5)
            assert recovered["type"] == "resync"
            assert recovered["reason"] == "listener-reconnected"
            assert "records" not in recovered
            assert "commitIds" not in recovered
        finally:
            listener.cancel()
            await asyncio.gather(listener, return_exceptions=True)

    run_identity_scenario(scenario)
