"""Contact fields use local metadata and preserve exact native value semantics."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.contact_migration import contact_upgrade, migration_failure_reason
from mp_crm.fields.json_schema import field_schema
from mp_crm.records.codec import decode, encode
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.filters import EqFilter, parse_filters

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition


def contact_field(
    kind: str, config: dict[str, object] | None = None
) -> FieldDefinition:
    return parse_definition(
        {
            "formatVersion": 2,
            "key": "ContactExample",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text"},
                "value": {"type": kind, "config": config or {}},
            },
        }
    ).field("value")


@pytest.mark.parametrize(
    ("raw", "country", "expected"),
    [
        ("+7 (987) 654-32-10", None, "+79876543210"),
        ("8 (987) 654 32 10", "RU", "+79876543210"),
        ("8 (987) 654 32 10", "US", "+79876543210"),
        ("79876543210", None, "+79876543210"),
        ("987 654-32-10", "RU", "+79876543210"),
        ("+1 (202) 555-0123", None, "+12025550123"),
        ("+44 20 7946 0018", "RU", "+442079460018"),
        ("020 7946 0018", "GB", "+442079460018"),
        ("+7 701 123 45 67", "RU", "+77011234567"),
    ],
)
def test_phone_input_normalizes_to_e164(
    raw: str, country: str | None, expected: str
) -> None:
    field = contact_field("phone", {"defaultCountry": country})
    assert decode(field, raw) == expected
    assert decode(field, expected) == expected


@pytest.mark.parametrize("raw", ["no phone", "123", "+999123456789", True, 79876543210])
def test_invalid_new_phone_values_are_rejected(raw: object) -> None:
    with pytest.raises(ValueValidationError):
        decode(contact_field("phone"), raw)


@pytest.mark.parametrize(
    ("kind", "config", "value", "reason"),
    [
        ("phone", {"maxLength": 10}, "9876543210", "normalization_constraint"),
        ("email", {"maxLength": 5}, "alice@example.com", "normalization_constraint"),
        (
            "multi_phone",
            {"maxItems": 1},
            "+79876543210;+12025550123",
            "normalization_constraint",
        ),
        ("phone", {"maxLength": 10}, "old invalid phone", "invalid_format"),
    ],
)
def test_migration_report_distinguishes_format_from_preserved_constraints(
    kind: str, config: dict[str, object], value: str, reason: str
) -> None:
    field = contact_field(kind, config)
    assert migration_failure_reason(field, value, "RU") == reason


def test_email_normalizes_domain_without_network_delivery_checks() -> None:
    field = contact_field("email")
    assert decode(field, "  Sales+order@EXAMPLE.COM  ") == "Sales+order@example.com"
    assert decode(field, None) is None
    assert decode(field, "") is None


@pytest.mark.parametrize(
    "raw",
    ["broken", "a@@example.com", "a b@example.com", "a\r\nBcc:x@example.com", 123],
)
def test_invalid_new_email_values_are_rejected(raw: object) -> None:
    with pytest.raises(ValueValidationError):
        decode(contact_field("email"), raw)


def test_multiple_contact_values_keep_order_and_duplicates() -> None:
    email = contact_field("multi_email")
    assert decode(email, ["a@EXAMPLE.COM", "b@example.com", "a@example.com"]) == (
        "a@example.com",
        "b@example.com",
        "a@example.com",
    )
    phone = contact_field("multi_phone", {"defaultCountry": "RU"})
    assert encode(decode(phone, ["8(987)6543210", "+1 202 555 0123"])) == [
        "+79876543210",
        "+12025550123",
    ]
    assert decode(phone, None) == ()
    with pytest.raises(ValueValidationError):
        decode(phone, ["+79876543210", "bad"])


@pytest.mark.parametrize(
    "config",
    [
        {"defaultCountry": "xx"},
        {"defaultCountry": "ZZ"},
        {"defaultCountry": []},
        {"displayFormat": "custom"},
        {"displayFormat": {}},
    ],
)
def test_phone_metadata_rejects_unknown_countries_and_formats(
    config: dict[str, object],
) -> None:
    with pytest.raises(DefinitionError):
        contact_field("phone", config)


def test_contact_wire_schema_describes_scalar_and_array_semantics() -> None:
    alternatives = field_schema(contact_field("email"))["anyOf"]
    assert is_object_array(alternatives)
    email = alternatives[0]
    assert is_string_object(email)
    assert email["format"] == "email"
    items = field_schema(contact_field("multi_phone"))["items"]
    assert is_string_object(items)
    assert items["pattern"] == r"^\+[1-9][0-9]{1,14}$"


def test_migration_preserves_rules_and_searches_for_invalid_legacy_contact_text() -> (
    None
):
    source = parse_definition(
        {
            "formatVersion": 2,
            "key": "ContactRules",
            "titleField": "name",
            "fields": {
                "name": {
                    "type": "short_text",
                    "rules": {
                        "visible": [{"field": "email", "op": "eq", "value": "unknown"}]
                    },
                },
                "email": {"type": "short_text"},
            },
        }
    )
    migrated = contact_upgrade((source,), (source,), None).definitions[0]
    assert migrated.field("email").type == "email"
    assert migrated.field("name").rules == source.field("name").rules
    for literal in ("unknown", " A@EXAMPLE.COM "):
        condition = parse_filters(
            [{"field": "email", "op": "eq", "value": literal}], migrated
        )[0]
        assert isinstance(condition, EqFilter)
        assert condition.value == literal
    with pytest.raises(ValueValidationError):
        decode(migrated.field("email"), "unknown")
