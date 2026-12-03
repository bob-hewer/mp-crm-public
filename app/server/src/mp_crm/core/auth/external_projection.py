"""Scope API integration field publication to authenticated bearer operations."""

from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar

_external: ContextVar[bool] = ContextVar("external_record_projection", default=False)


def external_read() -> bool:
    return _external.get()


@contextmanager
def external_projection() -> Generator[None]:
    token = _external.set(True)
    try:
        yield
    finally:
        _external.reset(token)
