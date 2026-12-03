"""Capture request SQL even when optional runtime profiling is disabled."""

from collections.abc import Generator
from contextlib import contextmanager

from sqlalchemy import event
from sqlalchemy.engine import Connection, Engine, ExecutionContext

from mp_crm.core.execution.profiling import current_profile


def _capture_sql(
    _connection: Connection,
    _cursor: object,
    statement: str,
    _parameters: object,
    context: ExecutionContext,
    _executemany: bool,  # noqa: FBT001 - SQLAlchemy event signature
) -> None:
    if (profile := current_profile()) is not None:
        profile.sql_started(context, statement)


@contextmanager
def capture_request_sql() -> Generator[None]:
    """Observe all engines without adding a nested HTTP request profile."""
    installed = event.contains(Engine, "before_cursor_execute", _capture_sql)
    if not installed:
        event.listen(Engine, "before_cursor_execute", _capture_sql)
    try:
        yield
    finally:
        if not installed:
            event.remove(Engine, "before_cursor_execute", _capture_sql)
