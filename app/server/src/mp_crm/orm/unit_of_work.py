"""SQLAlchemy transaction boundary with nested-operation failure semantics."""

import asyncio
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import TypeVar

from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from mp_crm.core.access.operation_state import prepared_operation_state
from mp_crm.core.contracts import (
    ConcurrentUnitOfWorkError,
    InactiveUnitOfWorkError,
    NestedOperationFailedError,
)
from mp_crm.core.execution.profiling import current_profile, profile_section
from mp_crm.orm.calculations.read_snapshot import snapshot_session
from mp_crm.records.operation_scope import record_roots

T = TypeVar("T")


@dataclass(slots=True)
class _TransactionState:
    session: AsyncSession
    owner: asyncio.Task[object]
    active: bool = True
    failed: bool = False
    after_success: list[Callable[[], Awaitable[None]]] = field(
        default_factory=list[Callable[[], Awaitable[None]]]
    )


class SqlAlchemyUnitOfWork:
    """Own outer transactions and join nested operations in the same task."""

    def __init__(
        self,
        session_factory: async_sessionmaker[AsyncSession],
        *,
        before_operation: Callable[[AsyncSession], Awaitable[None]] | None = None,
        before_prepared_read: Callable[[], None] | None = None,
    ) -> None:
        self._session_factory = session_factory
        self._before_operation = before_operation
        self._before_prepared_read = before_prepared_read
        self._state: ContextVar[_TransactionState | None] = ContextVar(
            "mp_crm_transaction_state",
            default=None,
        )

    @property
    def in_operation(self) -> bool:
        """Whether execute would join an ambient boundary rather than own rollback."""
        return self._state.get() is not None

    @property
    def session(self) -> AsyncSession:
        """Return the active session to SQLAlchemy persistence adapters."""
        state = self._require_owned_state()
        if state.failed:
            raise InactiveUnitOfWorkError
        return state.session

    def ensure_committable(self) -> None:
        """Reject rollback-only state before transactional finalizers run."""
        state = self._require_owned_state()
        if state.failed:
            raise NestedOperationFailedError

    def defer_after_success(self, callback: Callable[[], Awaitable[None]]) -> None:
        """Run bounded external work after the owned outer transaction closes."""
        self.ensure_committable()
        self._require_owned_state().after_success.append(callback)

    async def execute(
        self,
        operation: Callable[[], Awaitable[T]],
        *,
        read: bool = False,
        snapshot: bool = False,
    ) -> T:
        """Execute an outer or nested application transaction operation."""
        # The decorator owns read/write fencing; SQL transactions also permit
        # session heartbeats and audit observations on domain-read operations.
        existing = self._state.get()
        if existing is not None:
            self._validate_nested_state(existing)
            try:
                return await operation()
            except BaseException:
                existing.failed = True
                raise
        return await self._execute_outer(operation, read=read, snapshot=snapshot)

    async def _execute_outer(
        self, operation: Callable[[], Awaitable[T]], *, read: bool, snapshot: bool
    ) -> T:
        owner = self._current_task()
        async with self._operation_session(snapshot=snapshot) as session:
            state = _TransactionState(session=session, owner=owner)
            token = self._state.set(state)
            try:
                async with session.begin():
                    configuration_only = (
                        read
                        and record_roots() == frozenset()
                        and prepared_operation_state() is not None
                    )
                    prepared_read = (
                        configuration_only and self._before_prepared_read is not None
                    )
                    if current_profile() is not None and (
                        not configuration_only
                        or (self._before_operation is not None and not prepared_read)
                    ):
                        # Includes pool checkout, connection setup and pre-ping.
                        # It is deliberately not reported as pure pool wait.
                        with profile_section("acquire"):
                            await session.connection()
                    if prepared_read and self._before_prepared_read is not None:
                        self._before_prepared_read()
                    elif self._before_operation is not None:
                        with profile_section("runtime_admission"):
                            await self._before_operation(session)
                    result = await operation()
                    self.ensure_committable()
            finally:
                state.active = False
                self._state.reset(token)
        # Nothing here can access the completed transaction through this UoW.
        # Failure before commit/session exit never reaches these callbacks.
        for callback in state.after_success:
            try:
                await callback()
            except BaseException as error:
                error.add_note(
                    "After-success callback failed after the database transaction "
                    "committed and its session closed; the commit was not rolled back."
                )
                raise
        return result

    @asynccontextmanager
    async def _operation_session(
        self, *, snapshot: bool
    ) -> AsyncGenerator[AsyncSession]:
        async with self._session_factory() as ordinary:
            if not snapshot:
                yield ordinary
                return
            engine = ordinary.bind
            if isinstance(engine, AsyncEngine) and engine.dialect.name == "postgresql":
                async with snapshot_session(
                    self._session_factory, engine, self._before_operation
                ) as session:
                    yield session
            else:
                yield ordinary

    def _validate_nested_state(self, state: _TransactionState) -> None:
        if not state.active or state.failed:
            raise InactiveUnitOfWorkError
        if state.owner is not self._current_task():
            raise ConcurrentUnitOfWorkError

    def _require_owned_state(self) -> _TransactionState:
        state = self._state.get()
        if state is None or not state.active:
            raise InactiveUnitOfWorkError
        if state.owner is not self._current_task():
            raise ConcurrentUnitOfWorkError
        return state

    @staticmethod
    def _current_task() -> asyncio.Task[object]:
        task = asyncio.current_task()
        if task is None:
            raise InactiveUnitOfWorkError
        return task
