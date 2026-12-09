"""Admit only fully prepared API/worker processes, then own their presence lifecycle."""

import asyncio
from collections.abc import AsyncGenerator, Callable
from contextlib import asynccontextmanager
from functools import partial
from uuid import UUID

from dishka import AsyncContainer

from mp_crm.bootstrap.deployment_lifecycle import operation_ready
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission


@asynccontextmanager
async def prepared_execution(
    container: AsyncContainer,
    on_lost: Callable[[], None] | None = None,
    *,
    worker: bool = False,
    deployment: UUID | None = None,
) -> AsyncGenerator[None]:
    runtime = await container.get(RuntimeAdmission)
    await runtime.start(
        on_lost,
        worker=worker,
        deployment_ready=partial(operation_ready, identity=deployment)
        if deployment is not None
        else None,
    )
    monitor = asyncio.create_task(runtime.monitor())
    try:
        yield
    finally:
        monitor.cancel()
        await asyncio.gather(monitor, return_exceptions=True)
        await runtime.close()
