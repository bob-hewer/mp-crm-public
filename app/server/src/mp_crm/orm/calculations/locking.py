"""Transaction-scoped read fences and exclusive calculation writes, in fixed order."""

from sqlalchemy import func, select, true
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.core.execution.transaction_wait import transaction_wait_seconds
from mp_crm.orm.transaction_info import set_transaction_info

# Acquire before identity policy locks, schema locks, relation and record locks.
CALCULATION_LOCK = 71092026091571
_MODE_KEY = "mp_crm_calculation_lock_mode"


def set_operation_mode(session: AsyncSession, *, read: bool) -> None:
    set_transaction_info(
        session,
        _MODE_KEY,
        (session.sync_session.get_transaction(), "read" if read else "write"),
    )


def is_read_operation(session: AsyncSession) -> bool:
    return session.info.get(_MODE_KEY) == (
        session.sync_session.get_transaction(),
        "read",
    )


async def lock_calculations(
    executor: AsyncSession | AsyncConnection, *, shared: bool = False
) -> None:
    if isinstance(executor, AsyncSession):
        transaction = executor.sync_session.get_transaction()
        held = executor.info.get(_MODE_KEY)
        if held == (transaction, "write"):
            return
        if held == (transaction, "read"):
            if not shared:
                message = "A read operation cannot upgrade its calculation fence"
                raise RuntimeError(message)
            return
    timeout = f"{transaction_wait_seconds(5):g}s"
    await executor.execute(select(func.set_config("lock_timeout", timeout, true())))
    lock = func.pg_advisory_xact_lock_shared if shared else func.pg_advisory_xact_lock
    await executor.execute(select(lock(CALCULATION_LOCK)))
    if isinstance(executor, AsyncSession):
        set_transaction_info(
            executor,
            _MODE_KEY,
            (executor.sync_session.get_transaction(), "read" if shared else "write"),
        )
