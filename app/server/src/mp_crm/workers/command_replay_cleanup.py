"""Bounded cleanup of expired synchronous command results."""

from mp_crm.core.execution.i_command_replay_repository import ICommandReplayRepository
from mp_crm.core.execution.models import RunResult
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


class CommandReplayCleanupWorker:
    def __init__(
        self, uow: SqlAlchemyUnitOfWork, replays: ICommandReplayRepository
    ) -> None:
        self._uow, self._replays = uow, replays

    async def once(self) -> RunResult:
        removed = await self._uow.execute(self._replays.purge_expired)
        return RunResult(None, "succeeded" if removed else "idle")
