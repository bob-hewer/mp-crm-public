"""Admit only fully prepared API/worker processes, then own their presence lifecycle."""

import asyncio
from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager

from dishka import AsyncContainer

from mp_crm.orm.execution.runtime_admission import RuntimeAdmission


@asynccontextmanager
async def prepared_execution(
    container: AsyncContainer,
    on_lost: Callable[[], None] | None = None,
    *,
    worker: bool = False,
) -> AsyncGenerator[None]:
    runtime = await container.get(RuntimeAdmission)
    await runtime.start(on_lost, worker=worker)
    monitor = asyncio.create_task(runtime.monitor())
    try:
        yield
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        await runtime.close()
