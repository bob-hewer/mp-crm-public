"""Bounded transaction preparation budgets selected by trusted callers."""

from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar

_EXTENDED_WAIT_SECONDS = 15.0

_OVERRIDE: ContextVar[float | None] = ContextVar(
    "mp_crm_transaction_wait_override", default=None
)


def transaction_wait_seconds(default: float) -> float:
    override = _OVERRIDE.get()
    return default if override is None else override


@contextmanager
def extended_transaction_wait() -> Generator[None]:
    """Allow longer maintenance waits without changing concurrent requests."""
    token = _OVERRIDE.set(_EXTENDED_WAIT_SECONDS)
    try:
        yield
    finally:
        _OVERRIDE.reset(token)
