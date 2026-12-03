"""Pin publication gates before taking a non-blocking collection MVCC snapshot."""

from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager

from sqlalchemy import func, select, true
from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from mp_crm.orm.calculations.locking import CALCULATION_LOCK
from mp_crm.orm.identity.tables import ADMINISTRATION_LOCK

_KEY = "mp_crm_collection_snapshot"


def collection_snapshot(session: AsyncSession) -> bool:
    return session.info.get(_KEY) is True


@asynccontextmanager
async def snapshot_session(
    factory: async_sessionmaker[AsyncSession],
    engine: AsyncEngine,
    before_operation: Callable[[AsyncSession], Awaitable[None]] | None,
) -> AsyncGenerator[AsyncSession]:
    # A lock-waiting statement itself captures a snapshot. Acquire session gates
    # in READ COMMITTED first, then start REPEATABLE READ on the same connection.
    async with engine.connect() as connection:
        try:
            async with factory(bind=connection) as admission, admission.begin():
                if before_operation is not None:
                    await before_operation(admission)
                await admission.execute(
                    select(func.set_config("lock_timeout", "5s", true()))
                )
                for key in (CALCULATION_LOCK, ADMINISTRATION_LOCK):
                    await admission.execute(select(func.pg_advisory_lock_shared(key)))
            await connection.execution_options(isolation_level="REPEATABLE READ")
            async with factory(bind=connection) as session:
                session.info[_KEY] = True
                yield session
            for key in (ADMINISTRATION_LOCK, CALCULATION_LOCK):
                await connection.execute(select(func.pg_advisory_unlock_shared(key)))
            await connection.commit()
        except BaseException:
            # Also covers cancellation while acquiring an uncertain session lock.
            # Never return a connection retaining session gates to the pool.
            await connection.invalidate()
            raise
