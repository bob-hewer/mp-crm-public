"""Durable tombstones and expiration of unattached upload drafts."""

from datetime import timedelta

from sqlalchemy import delete, func, select, update

from mp_crm.orm.collaboration.tables import attachments, blob_deletions
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork

BATCH_SIZE = 20
DRAFT_LIFETIME = timedelta(days=3)
RETRY_DELAY = timedelta(minutes=5)


class BlobCleanupRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow

    async def pending(self) -> tuple[tuple[str, str], ...]:
        now = func.clock_timestamp()
        expired = (
            select(attachments.c.id)
            .where(
                attachments.c.record_id.is_(None),
                attachments.c.created_at < now - DRAFT_LIFETIME,
            )
            .limit(BATCH_SIZE)
            .with_for_update(skip_locked=True)
        )
        await self._uow.session.execute(
            delete(attachments).where(attachments.c.id.in_(expired))
        )
        rows = (
            (
                await self._uow.session.execute(
                    select(blob_deletions)
                    .where(blob_deletions.c.retry_at <= now)
                    .order_by(blob_deletions.c.retry_at)
                    .limit(BATCH_SIZE)
                    .with_for_update(skip_locked=True)
                )
            )
            .mappings()
            .all()
        )
        for row in rows:
            await self._uow.session.execute(
                update(blob_deletions)
                .where(
                    blob_deletions.c.backend == row["backend"],
                    blob_deletions.c.blob_key == row["blob_key"],
                )
                .values(retry_at=now + RETRY_DELAY)
            )
        return tuple((str(row["backend"]), str(row["blob_key"])) for row in rows)

    async def acknowledge(self, backend: str, key: str) -> None:
        await self._uow.session.execute(
            delete(blob_deletions).where(
                blob_deletions.c.backend == backend, blob_deletions.c.blob_key == key
            )
        )
