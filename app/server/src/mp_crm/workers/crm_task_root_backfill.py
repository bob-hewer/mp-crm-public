"""Resume published root migrations with runtime privileges in bounded transactions."""

from sqlalchemy import delete, select, update

from mp_crm.core.access.crm_task_roots import CrmTaskRoots
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.models import RunResult
from mp_crm.records.storage import crm_task_root_backfill
from mp_crm.records.writer import RecordWriter


class CrmTaskRootBackfill:
    def __init__(
        self, uow: IUnitOfWork, roots: CrmTaskRoots, writer: RecordWriter
    ) -> None:
        self.uow, self.roots, self.writer = uow, roots, writer

    async def once(self) -> RunResult:
        table = crm_task_root_backfill
        store = self.roots.store

        async def read_pending() -> str | None:
            return await store.uow.session.scalar(
                select(table.c.object_key).order_by(table.c.object_key).limit(1)
            )

        key = await self.uow.execute(read_pending, read=True)
        if key is None:
            return RunResult(None, "idle")

        async def batch() -> None:
            session = store.uow.session
            match = table.c.object_key == key
            row = (
                await session.execute(select(table).where(match).with_for_update())
            ).one_or_none()
            if row is None:
                return
            definition = await store.registry.get(session, row.object_key)
            after = await self.roots.backfill_page(
                self.writer, definition, row.actor_id, row.after_id
            )
            if after is None:
                await session.execute(delete(table).where(match))
            else:
                await session.execute(update(table).where(match).values(after_id=after))

        await self.uow.execute(batch)
        return RunResult(None, "succeeded")

    async def finish(self) -> None:
        while (await self.once()).status != "idle":
            pass
