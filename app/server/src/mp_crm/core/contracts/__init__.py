"""Infrastructure-independent core contracts."""

from mp_crm.core.contracts.i_database_probe import IDatabaseProbe
from mp_crm.core.contracts.i_unit_of_work import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    IUnitOfWork,
    NestedOperationFailedError,
    TransactionOperation,
)

__all__ = [
    "ConcurrentUnitOfWorkError",
    "IDatabaseProbe",
    "IUnitOfWork",
    "InactiveUnitOfWorkError",
    "NestedOperationFailedError",
    "TransactionOperation",
]
