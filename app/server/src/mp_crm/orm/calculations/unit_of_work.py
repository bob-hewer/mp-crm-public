"""Serialization policy around the existing UoW, not a second transaction manager."""

from mp_crm.core.contracts import TransactionOperation
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


class CalculationUnitOfWork:
    def __init__(self, delegate: SqlAlchemyUnitOfWork) -> None:
        self._delegate = delegate

    async def execute[T](
        self, operation: TransactionOperation[T], *, read: bool = False
    ) -> T:
        async def protected() -> T:
            await lock_calculations(self._delegate.session, shared=read)
            return await operation()

        return await self._delegate.execute(protected)
