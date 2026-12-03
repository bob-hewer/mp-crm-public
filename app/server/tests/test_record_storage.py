"""Native storage types retain their schema and avoid unused allocations."""

from __future__ import annotations

from typing import cast

import pytest
from sqlalchemy import ARRAY, String, Text
from sqlalchemy.dialects.postgresql import dialect

from mp_crm.records import storage

TYPE_CASES = (
    ("short_text", "VARCHAR(500)", {"String"}),
    ("long_text", "TEXT", {"Text"}),
    ("rich_text", "JSONB", {"JSONB"}),
    ("image", "JSONB", {"JSONB"}),
    ("attachments", "TEXT[]", {"ARRAY", "Text"}),
    ("integer", "BIGINT", {"BigInteger"}),
    ("decimal", "NUMERIC", {"Numeric"}),
    ("currency", "NUMERIC", {"Numeric"}),
    ("duration", "BIGINT", {"BigInteger"}),
    ("enum", "TEXT", {"Text"}),
    ("url", "TEXT", {"Text"}),
    ("multi_enum", "TEXT[]", {"ARRAY", "Text"}),
    ("multi_url", "TEXT[]", {"ARRAY", "Text"}),
    ("string_array", "TEXT[]", {"ARRAY", "Text"}),
    ("boolean", "BOOLEAN", {"Boolean"}),
    ("date", "DATE", {"Date"}),
    ("datetime", "TIMESTAMP WITH TIME ZONE", {"DateTime"}),
)
CONSTRUCTORS = frozenset(
    {
        "String",
        "Text",
        "JSONB",
        "ARRAY",
        "BigInteger",
        "Numeric",
        "Boolean",
        "Date",
        "DateTime",
    },
)
SCALAR_SAMPLE_SIZE = 100


@pytest.mark.parametrize(("field_type", "sql_type", "allowed"), TYPE_CASES)
def test_native_column_type_and_fresh_instance(
    field_type: str, sql_type: str, allowed: set[str]
) -> None:
    del allowed
    first = storage.column_type(field_type)
    second = storage.column_type(field_type)
    assert str(first.compile(dialect=dialect())) == sql_type
    assert first is not second


@pytest.mark.parametrize(("field_type", "sql_type", "allowed"), TYPE_CASES)
def test_constructs_only_the_selected_type(
    monkeypatch: pytest.MonkeyPatch,
    field_type: str,
    sql_type: str,
    allowed: set[str],
) -> None:
    def unused_constructor(*args: object, **kwargs: object) -> object:
        del args, kwargs
        pytest.fail("Constructed a SQL type unrelated to the requested field")

    for name in CONSTRUCTORS - allowed:
        monkeypatch.setattr(storage, name, unused_constructor)
    assert str(storage.column_type(field_type).compile(dialect=dialect())) == sql_type


@pytest.mark.parametrize(
    "field_type", ["attachments", "multi_enum", "multi_url", "string_array"]
)
def test_arrays_keep_tuple_and_dimension_contract(field_type: str) -> None:
    first = storage.column_type(field_type)
    second = storage.column_type(field_type)
    assert isinstance(first, ARRAY)
    assert isinstance(second, ARRAY)
    assert first.dimensions == 1
    assert first.as_tuple is True
    first_array = cast("ARRAY[str]", first)
    second_array = cast("ARRAY[str]", second)
    assert isinstance(first_array.item_type, Text)
    assert first_array.item_type is not second_array.item_type


def test_scalar_constructor_count_is_linear(monkeypatch: pytest.MonkeyPatch) -> None:
    calls = 0

    def selected_type(length: int) -> String:
        nonlocal calls
        calls += 1
        return String(length)

    monkeypatch.setattr(storage, "String", selected_type)
    for _ in range(SCALAR_SAMPLE_SIZE):
        storage.column_type("short_text")
    assert calls == SCALAR_SAMPLE_SIZE


def test_unknown_storage_type_preserves_failure_contract() -> None:
    with pytest.raises(KeyError, match="not_a_field"):
        storage.column_type("not_a_field")
