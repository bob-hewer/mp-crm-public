"""Typed structural assertions shared by acceptance tests."""

from datetime import date

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object


def object_value(value: object) -> dict[str, object]:
    assert is_string_object(value), "Expected a JSON object with string keys"
    return value


def array_value(value: object) -> list[object]:
    assert is_object_array(value), "Expected a JSON array"
    return value


def object_items(value: object) -> list[dict[str, object]]:
    return [object_value(item) for item in array_value(value)]


def integer_value(value: object) -> int:
    assert type(value) is int, "Expected an integer, not bool or a numeric string"
    return value


def date_value(value: object) -> date:
    assert type(value) is date, "Expected a calendar date without time"
    return value


def nested_value(value: object, *keys: str | int) -> object:
    current = value
    for key in keys:
        if isinstance(key, int):
            current = array_value(current)[key]
        else:
            current = object_value(current)[key]
    return current
