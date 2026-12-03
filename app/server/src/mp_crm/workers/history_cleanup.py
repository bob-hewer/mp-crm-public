"""History cleanup uses the existing maintenance lane and transaction owner."""

from mp_crm.core.execution.models import RunResult
from mp_crm.orm.execution.history_retention import ExecutionHistoryRetention
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


class ExecutionHistoryCleanupWorker:
    def __init__(
        self, uow: SqlAlchemyUnitOfWork, history: ExecutionHistoryRetention
    ) -> None:
        self._uow, self._history = uow, history

    async def once(self) -> RunResult:
        removed = await self._uow.execute(self._history.purge_expired)
        return RunResult(None, "succeeded" if removed else "idle")
