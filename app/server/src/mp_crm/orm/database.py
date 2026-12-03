"""SQLAlchemy engine and session-factory lifecycle."""

from sqlalchemy import event
from sqlalchemy.engine import Connection, ExceptionContext, ExecutionContext
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from mp_crm.core.config import Settings
from mp_crm.core.execution.profiling import current_profile


def _sql_started(
    _connection: Connection,
    _cursor: object,
    statement: str,
    _parameters: object,
    context: ExecutionContext,
    _executemany: bool,  # noqa: FBT001 - SQLAlchemy positional event contract.
) -> None:
    if (profile := current_profile()) is not None:
        profile.sql_started(context, statement)


def _sql_finished(
    _connection: Connection,
    _cursor: object,
    _statement: str,
    _parameters: object,
    context: ExecutionContext,
    _executemany: bool,  # noqa: FBT001 - SQLAlchemy positional event contract.
) -> None:
    if (profile := current_profile()) is not None:
        profile.sql_finished(context)


def _sql_failed(context: ExceptionContext) -> None:
    if (
        context.execution_context is not None
        and (profile := current_profile()) is not None
    ):
        profile.sql_finished(context.execution_context)


class Database:
    """Own the process-wide engine and session factory."""

    def __init__(self, settings: Settings) -> None:
        self._engine = create_async_engine(
            settings.database_url.get_secret_value(),
            pool_size=settings.database_pool_size,
            max_overflow=settings.database_max_overflow,
            pool_timeout=settings.database_pool_timeout_seconds,
            pool_pre_ping=True,
            hide_parameters=True,
        )
        self._session_factory = async_sessionmaker(
            self._engine,
            expire_on_commit=False,
            autobegin=False,
        )
        if settings.request_profiling_enabled:
            event.listen(
                self._engine.sync_engine, "before_cursor_execute", _sql_started
            )
            event.listen(
                self._engine.sync_engine, "after_cursor_execute", _sql_finished
            )
            event.listen(self._engine.sync_engine, "handle_error", _sql_failed)

    @property
    def engine(self) -> AsyncEngine:
        """Return the shared engine for infrastructure adapters."""
        return self._engine

    @property
    def session_factory(self) -> async_sessionmaker[AsyncSession]:
        """Create operation-scoped sessions on demand."""
        return self._session_factory

    async def close(self) -> None:
        """Close the connection pool during application shutdown."""
        await self._engine.dispose()
