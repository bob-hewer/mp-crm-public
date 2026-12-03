"""Bounded canonical JSON shared by bundles and the current source artifact."""

import hashlib
import json

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object

MAX_BUNDLE_BYTES = 1_048_576
MAX_JSON_NODES = 50_000
MAX_JSON_DEPTH = 48


def canonical(value: object, *, aggregate: bool = False) -> str:
    """Preserve resource limits; the assembled model can span many resources."""
    pending = [(value, 0)]
    count = 0
    while pending:
        item, depth = pending.pop()
        count += 1
        if (not aggregate and count > MAX_JSON_NODES) or depth > MAX_JSON_DEPTH:
            error_message = "Configuration exceeds the structural budget"
            raise ConfigurationInvalidError(error_message)
        if is_string_object(item):
            pending.extend((child, depth + 1) for child in item.values())
        elif is_object_array(item):
            pending.extend((child, depth + 1) for child in item)
        elif item is not None and type(item) not in {str, int, float, bool}:
            raise ConfigurationInvalidError
    try:
        encoded = json.dumps(
            value,
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
            allow_nan=False,
        )
    except (ValueError, TypeError, RecursionError):
        raise ConfigurationInvalidError from None
    if not aggregate and len(encoded.encode("utf-8")) > MAX_BUNDLE_BYTES:
        error_message = "Configuration exceeds the source size budget"
        raise ConfigurationInvalidError(error_message)
    return encoded


def digest(encoded: str) -> str:
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def object_value(
    value: object, allowed: set[str], required: set[str]
) -> dict[str, object]:
    if not is_string_object(value) or not required <= set(value) <= allowed:
        raise ConfigurationInvalidError
    return value
