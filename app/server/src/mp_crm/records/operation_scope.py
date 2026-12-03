"""Explicit record-only operation intent, inherited by nested application calls."""

from collections.abc import Generator
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass

from mp_crm.records.task_completion import task_completion_fields
from mp_crm.relations.models import RecordReference

_ROOTS: ContextVar[frozenset[str] | None] = ContextVar(
    "record_operation_roots", default=None
)
IDENTITY_OBJECTS = frozenset({"User", "Group", "Role"})


@dataclass(frozen=True, slots=True)
class RecordTarget:
    reference: RecordReference
    # None is a read; a known scalar patch is the only fine-grained mutation.
    fields: frozenset[str] | None = None


_TARGET: ContextVar[RecordTarget | None] = ContextVar(
    "record_operation_target", default=None
)


def operation_target() -> RecordTarget | None:
    return _TARGET.get()


@contextmanager
def record_target(
    reference: RecordReference | None, *, fields: frozenset[str] | None = None
) -> Generator[None]:
    """Trusted application/transport intent, fixed before entering the outer UoW."""
    if reference is not None and fields is not None:
        fields = task_completion_fields(reference.object_key, fields)
    target = RecordTarget(reference, fields) if reference is not None else None
    token = _TARGET.set(target if _TARGET.get() is None else _TARGET.get())
    try:
        yield
    finally:
        _TARGET.reset(token)


def record_roots() -> frozenset[str] | None:
    return _ROOTS.get()


def record_only_operation() -> bool:
    roots = record_roots()
    return (
        bool(roots) and not bool(roots & IDENTITY_OBJECTS)
        if roots is not None
        else False
    )


@contextmanager
def record_operation(objects: frozenset[str] | None) -> Generator[None]:
    """Transport/application selects the roots; never serialized or client supplied."""
    token = _ROOTS.set(objects if _ROOTS.get() is None else _ROOTS.get())
    try:
        yield
    finally:
        _ROOTS.reset(token)
