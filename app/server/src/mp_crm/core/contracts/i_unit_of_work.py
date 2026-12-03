"""Application transaction contract without SQLAlchemy dependencies."""

from collections.abc import Awaitable, Callable
from typing import Protocol, TypeVar

T = TypeVar("T")
TransactionOperation = Callable[[], Awaitable[T]]


class InactiveUnitOfWorkError(RuntimeError):
    """Raised when a completed transactional context is reused."""

    def __init__(self) -> None:
        super().__init__("Transaction scope is no longer usable")


class ConcurrentUnitOfWorkError(RuntimeError):
    """Raised when another task tries to share an active transaction."""

    def __init__(self) -> None:
        super().__init__("An active unit of work cannot be shared with another task")


class NestedOperationFailedError(RuntimeError):
    """Raised when a caught nested failure has poisoned the outer transaction."""

    def __init__(self) -> None:
        super().__init__("Nested operation failed; transaction must roll back")


class IUnitOfWork(Protocol):
    """Execute one application operation inside an explicit transaction."""

    async def execute(
        self, operation: TransactionOperation[T], *, read: bool = False
    ) -> T:
        """Commit or roll back one operation; nested calls inherit its mode.

        read=True permits concurrent domain reads under shared consistency fences.
        Session heartbeats and read-observation audit may still write operational
        tables. Domain mutations require the default exclusive outer operation.
        """
        ...
