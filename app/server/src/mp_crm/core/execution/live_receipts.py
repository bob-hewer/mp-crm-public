"""Optional HTTP evidence of successfully committed live-record transactions."""

from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar

_receipts: ContextVar[list[str] | None] = ContextVar(
    "live_commit_receipts", default=None
)
_AMBIGUOUS_COUNT = 2


@contextmanager
def collect_live_receipts() -> Generator[list[str]]:
    values: list[str] = []
    token = _receipts.set(values)
    try:
        yield values
    finally:
        _receipts.reset(token)


def committed_live_receipt(receipt: str | None) -> None:
    values = _receipts.get()
    # Multiple transactions cannot prove which transaction produced a response
    # record. Keep two sentinels and omit the HTTP optimization in that case.
    if (
        receipt is not None
        and values is not None
        and receipt not in values
        and len(values) < _AMBIGUOUS_COUNT
    ):
        values.append(receipt)


def response_live_receipt() -> str | None:
    values = _receipts.get()
    return values[0] if values is not None and len(values) == 1 else None


def collecting_live_receipts() -> bool:
    return _receipts.get() is not None
