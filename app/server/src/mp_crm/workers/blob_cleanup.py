"""Delete files after metadata commits; failed storage operations retain tombstones."""

from functools import partial

from mp_crm.core.execution.models import RunResult
from mp_crm.files.i_storage import IBlobStorage, StorageError
from mp_crm.orm.collaboration.blob_cleanup import BlobCleanupRepository
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


class BlobCleanupWorker:
    def __init__(
        self,
        uow: SqlAlchemyUnitOfWork,
        repository: BlobCleanupRepository,
        storage: IBlobStorage,
    ) -> None:
        self._uow, self._repository, self._storage = uow, repository, storage

    async def once(self) -> RunResult:
        rows = await self._uow.execute(self._repository.pending)
        for backend, key in rows:
            try:
                await self._storage.delete(backend, key)
            except (StorageError, OSError):
                continue
            await self._uow.execute(partial(self._repository.acknowledge, backend, key))
        return RunResult(None, "succeeded" if rows else "idle")
