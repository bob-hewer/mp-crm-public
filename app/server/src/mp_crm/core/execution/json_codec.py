"""Bounded canonical JSON, shared by payload validation and idempotency comparison."""

from __future__ import annotations

import json
import math

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.execution.errors import ExecutionValidationError

MAX_PAYLOAD_BYTES = 65_536
MAX_DEPTH = 12
MAX_ITEMS = 4096
RECORD_DEPTH = 80
RECORD_ITEMS = 100_000
RECORD_BYTES = 2_200_000
RECORD_CHANGE_BYTES = RECORD_BYTES * 2 + MAX_PAYLOAD_BYTES


def canonical_json(
    value: object,
    *,
    maximum_bytes: int = MAX_PAYLOAD_BYTES,
    maximum_depth: int = MAX_DEPTH,
    maximum_items: int = MAX_ITEMS,
) -> str:
    remaining = [maximum_items]
    _check(value, 0, remaining, maximum_depth)
    encoded = json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    try:
        size = len(encoded.encode("utf-8"))
    except UnicodeEncodeError:
        msg = "Invalid Unicode in JSON string"
        raise ExecutionValidationError(msg) from None
    if size > maximum_bytes:
        msg = f"JSON document exceeds the limit of {maximum_bytes} bytes"
        raise ExecutionValidationError(msg)
    return encoded


MAX_INTEGER_BITS = 256


def _check_number(value: object) -> None:
    if type(value) is int and value.bit_length() > MAX_INTEGER_BITS:
        raise ExecutionValidationError
    if type(value) is float and not math.isfinite(value):
        raise ExecutionValidationError


def _check(value: object, depth: int, remaining: list[int], maximum_depth: int) -> None:
    remaining[0] -= 1
    if remaining[0] < 0:
        msg = "JSON document exceeds the item limit"
        raise ExecutionValidationError(msg)
    if depth > maximum_depth:
        msg = f"JSON nesting exceeds {maximum_depth} levels"
        raise ExecutionValidationError(msg)
    if value is None or type(value) in {bool, str}:
        return
    if type(value) in {int, float}:
        _check_number(value)
        return
    if is_object_array(value):
        for item in value:
            _check(item, depth + 1, remaining, maximum_depth)
        return
    if is_string_object(value) and all(type(key) is str for key in value):
        for key, item in value.items():
            _check(key, depth + 1, remaining, maximum_depth)
            _check(item, depth + 1, remaining, maximum_depth)
        return
    raise ExecutionValidationError


def json_object(
    encoded: str, *, record: bool = False, maximum_bytes: int = RECORD_BYTES
) -> dict[str, object]:
    try:
        value: object = json.loads(encoded)
    except (ValueError, RecursionError):
        raise ExecutionValidationError from None
    if not is_string_object(value):
        raise ExecutionValidationError
    if record:
        record_json(value, maximum_bytes=maximum_bytes)
    else:
        canonical_json(value)
    return value


def record_json(value: object, *, maximum_bytes: int = RECORD_BYTES) -> str:
    """Record snapshots include bounded nested field documents, unlike job payloads."""
    return canonical_json(
        value,
        maximum_bytes=maximum_bytes,
        maximum_depth=RECORD_DEPTH,
        maximum_items=RECORD_ITEMS,
    )
