"""Runtime shape checks for untrusted container values at parsing boundaries."""

from datetime import datetime
from typing import TypeGuard, cast
from uuid import UUID


def is_object_array(value: object) -> TypeGuard[list[object]]:
    """Recognize an array; its elements still require domain validation."""
    return isinstance(value, list)


def is_object_tuple(value: object) -> TypeGuard[tuple[object, ...]]:
    return isinstance(value, tuple)


def is_string_object(value: object) -> TypeGuard[dict[str, object]]:
    """Recognize an object with string keys, without trusting its values."""
    if not isinstance(value, dict):
        return False
    entries = cast("dict[object, object]", value)
    return all(isinstance(key, str) for key in entries)


def is_text(value: object) -> TypeGuard[str]:
    return isinstance(value, str)


def is_uuid(value: object) -> TypeGuard[UUID]:
    return isinstance(value, UUID)


def is_timestamp(value: object) -> TypeGuard[datetime]:
    return isinstance(value, datetime)


def is_boolean(value: object) -> TypeGuard[bool]:
    return isinstance(value, bool)


def is_integer(value: object) -> TypeGuard[int]:
    return isinstance(value, int)
