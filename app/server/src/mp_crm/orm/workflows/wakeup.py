"""Wake the internal worker after a new workflow invocation commits."""

import asyncio
import logging

import psycopg

logger = logging.getLogger(__name__)


async def listen_workflow_ready(database_url: str, wake: asyncio.Event) -> None:
    dsn = database_url.replace("postgresql+psycopg://", "postgresql://", 1)
    while True:
        try:
            async with await psycopg.AsyncConnection.connect(
                dsn, autocommit=True
            ) as conn:
                await conn.execute("LISTEN mp_crm_workflow_ready")
                wake.set()
                async for _ in conn.notifies():
                    wake.set()
        except (psycopg.Error, OSError):
            logger.warning(
                "Workflow wakeup listener disconnected; polling remains active"
            )
            await asyncio.sleep(2)
