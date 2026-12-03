"""Narrowing helpers validate container shape without inventing field semantics."""

from __future__ import annotations

from datetime import UTC, datetime
from uuid import uuid4

import pytest

from mp_crm.core.contracts.value_shapes import (
    is_boolean,
    is_integer,
    is_object_array,
    is_object_tuple,
    is_string_object,
    is_text,
    is_timestamp,
    is_uuid,
)


@pytest.mark.parametrize(
    ("candidate", "accepted"),
    [
        ({}, True),
        ({"key": None}, True),
        ({1: "invalid key"}, False),
        ([], False),
        (None, False),
    ],
    ids=["empty-object", "opaque-value", "non-string-key", "array", "null"],
)
def test_string_object_requires_string_keys(
    candidate: object, *, accepted: bool
) -> None:
    assert is_string_object(candidate) is accepted


def test_containers_do_not_coerce_each_other_or_validate_their_elements() -> None:
    value = object()
    assert is_object_array([value])
    assert not is_object_array((value,))
    assert is_object_tuple((value,))
    assert not is_object_tuple([value])


def test_scalar_guards_keep_actual_runtime_types() -> None:
    assert is_text("0")
    assert not is_text(0)
    assert is_boolean(value=False)
    assert not is_boolean(0)
    assert is_integer(0)
    assert not is_integer("0")
    # Deliberately mirrors isinstance(value, int); field codecs separately reject bool.
    assert is_integer(value=True)
    identifier = uuid4()
    assert is_uuid(identifier)
    assert not is_uuid(str(identifier))
    moment = datetime.now(UTC)
    assert is_timestamp(moment)
    assert not is_timestamp(moment.isoformat())
