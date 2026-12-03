"""Committed workflow wakeups interrupt an idle worker's polling interval."""

import asyncio
import os
from contextlib import suppress

import psycopg
import pytest

from mp_crm.orm.workflows.wakeup import listen_workflow_ready


def test_workflow_wakeup_observes_commit_only() -> None:
    url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires a disposable PostgreSQL instance")

    async def scenario(database_url: str) -> None:
        wake = asyncio.Event()
        listener = asyncio.create_task(listen_workflow_ready(database_url, wake))
        try:
            await asyncio.wait_for(wake.wait(), 5)
            wake.clear()
            dsn = database_url.replace("postgresql+psycopg://", "postgresql://", 1)
            async with await psycopg.AsyncConnection.connect(dsn) as conn:
                await conn.execute("NOTIFY mp_crm_workflow_ready")
                await conn.rollback()
                await conn.execute("NOTIFY mp_crm_workflow_ready")
                assert not wake.is_set()
                await conn.commit()
                await asyncio.wait_for(wake.wait(), 1)
        finally:
            listener.cancel()
            with suppress(asyncio.CancelledError):
                await listener

    asyncio.run(scenario(url))
