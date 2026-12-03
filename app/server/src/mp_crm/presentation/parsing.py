"""Bounded primitives for presentation metadata validation."""

from __future__ import annotations

import re

from mp_crm.core.contracts.value_shapes import (
    is_object_array,
    is_string_object,
    is_text,
)
from mp_crm.records.errors import fail_definition

CONTROL_CHARACTER_MAX = 32


FIELD_KEY = re.compile(r"^[a-z][A-Za-z0-9]{0,62}$")
NODE_KEY = re.compile(r"^[a-z][A-Za-z0-9-]{0,62}$")
OBJECT_KEY = re.compile(r"^[A-Z][A-Za-z0-9]{0,62}$")
COLOR = re.compile(r"^#[0-9a-fA-F]{6}$")


def unique_node_key(used: set[str], hint: str) -> str:
    """Deterministic bounded identity for appended presentation nodes."""
    base = hint[:63]
    candidate = base
    suffix = 1
    while candidate in used:
        ending = f"-{suffix}"
        candidate = base[: 63 - len(ending)] + ending
        suffix += 1
    used.add(candidate)
    return candidate


def mapping(raw: object, allowed: set[str], label: str) -> dict[str, object]:
    if not is_string_object(raw):
        fail_definition(f"{label} must be an object")
    result = raw
    if any(not is_text(key) for key in result) or set(result) - allowed:
        fail_definition(f"Unsupported properties in {label}")
    return result


def text(raw: object, label: str, *, minimum: int = 1, maximum: int = 120) -> str:
    if not isinstance(raw, str) or not minimum <= len(raw) <= maximum:
        fail_definition(f"Invalid {label}")
    if any(ord(character) < CONTROL_CHARACTER_MAX for character in raw):
        fail_definition(f"Control characters are not allowed in {label}")
    return raw


def field_key(raw: object) -> str:
    result = text(raw, "field key", maximum=63)
    if not FIELD_KEY.fullmatch(result):
        fail_definition("Invalid presentation field key")
    return result


def integer(raw: object, label: str, minimum: int, maximum: int) -> int:
    if (
        isinstance(raw, bool)
        or not isinstance(raw, int)
        or not minimum <= raw <= maximum
    ):
        fail_definition(f"Invalid {label}")
    return raw


def boolean(raw: object, label: str) -> bool:
    if not isinstance(raw, bool):
        fail_definition(f"{label} must be boolean")
    return raw


def array(raw: object, label: str, maximum: int) -> list[object]:
    if not is_object_array(raw) or len(raw) > maximum:
        fail_definition(f"Invalid or oversized {label}")
    return raw
