"""Recipient admission shares the committed durable lease lifecycle."""

from sqlalchemy import func, select, true
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql.elements import ColumnElement

from mp_crm.orm.execution.tables import jobs

RECIPIENT_CLAIM_LOCK = 710920261018


async def claim_recipient(session: AsyncSession, *, fair: bool) -> ColumnElement[bool]:
    if not fair:
        return true()
    # This lock covers only claim transactions, never external network I/O.
    # The next READ COMMITTED statement sees the previous committed lease.
    await session.execute(select(func.pg_advisory_xact_lock(RECIPIENT_CLAIM_LOCK)))
    active = jobs.alias("active_recipient")
    return (
        ~select(active.c.id)
        .where(
            active.c.status == "running",
            active.c.leased_until > func.statement_timestamp(),
            active.c.id != jobs.c.id,
            func.coalesce(active.c.recipient_key, active.c.handler)
            == func.coalesce(jobs.c.recipient_key, jobs.c.handler),
        )
        .exists()
    )
