"""Deferred pure coverage for field codecs, wire schemas and schema plans."""

from __future__ import annotations

from copy import deepcopy
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy.dialects import postgresql
from sqlalchemy.schema import CreateTable

from mp_crm.fields.catalogue import DURATION_MAX_SECONDS
from mp_crm.fields.configuration import normalize_config
from mp_crm.fields.json_schema import field_schema
from mp_crm.records.codec import decode, encode
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.filters import EqFilter, parse_filters
from mp_crm.records.schema_change import plan_changes
from mp_crm.records.schema_plan import prepare_plan, source_digest
from mp_crm.records.storage import record_table
from mp_crm.records.system_catalogue import SystemCatalogue
from mp_crm.records.write_access import RecordWriteAccess

CONFIGURED_DECIMAL_PLACES = 2


@pytest.mark.parametrize("mode", ["checkbox", "switch"])
def test_two_state_booleans_are_non_nullable_with_a_false_default(mode: str) -> None:
    definition = parse_definition(
        business_definition({"type": "boolean", "config": {"displayMode": mode}})
    )
    field = definition.field("value")
    assert field.required
    assert field.has_default
    assert field.default is False
    assert field.config["nullable"] is False
    assert decode(field, field.default) is False
    with pytest.raises(ValueValidationError):
        decode(field, None)
    assert "anyOf" not in field_schema(field)
    ddl = str(
        CreateTable(record_table(definition)).compile(dialect=postgresql.dialect())
    )
    assert "value IS NOT NULL" in ddl


def test_boolean_select_preserves_null_and_configured_default() -> None:
    nullable = parse_definition(business_definition({"type": "boolean"})).field("value")
    assert decode(nullable, None) is None
    assert not nullable.has_default
    non_nullable = parse_definition(
        business_definition(
            {
                "type": "boolean",
                "config": {"nullable": False},
                "defaultValue": True,
            }
        )
    ).field("value")
    assert non_nullable.default is True
    with pytest.raises(ValueValidationError):
        decode(non_nullable, None)


if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition


def business_definition(field: dict[str, object]) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "TypedExample",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text", "required": True},
            "value": field,
        },
    }


def _definition(kind: str, config: dict[str, object] | None = None) -> ObjectDefinition:
    return parse_definition(business_definition({"type": kind, "config": config or {}}))


@pytest.mark.parametrize(
    ("kind", "config", "value", "expected"),
    [
        ("short_text", {}, "", None),
        ("long_text", {}, "long", "long"),
        ("integer", {}, 0, 0),
        ("decimal", {"precision": 3}, "0.125", Decimal("0.125")),
        ("currency", {"currency": "RUB", "precision": 2}, "12.50", Decimal("12.50")),
        ("boolean", {}, False, False),
        ("date", {}, "2026-09-15", date(2026, 9, 15)),
        (
            "datetime",
            {},
            "2026-09-15T10:00:00+03:00",
            datetime(2026, 9, 15, 7, tzinfo=UTC),
        ),
        ("duration", {}, 60, 60),
        ("enum", {"options": ["new", "done"]}, "new", "new"),
        ("multi_enum", {"options": ["a", "b"]}, ["b", "a", "b"], ("b", "a")),
        ("url", {}, "HTTPS://EXAMPLE.COM", "https://example.com/"),
        (
            "multi_url",
            {},
            ["https://example.com", "https://example.com"],
            ("https://example.com/", "https://example.com/"),
        ),
        ("string_array", {}, ["", "a", "a"], ("", "a", "a")),
    ],
)
def test_each_scalar_family_has_exact_normalization(
    kind: str,
    config: dict[str, object],
    value: object,
    expected: object,
) -> None:
    field = _definition(kind, config).field("value")
    assert decode(field, value) == expected
    assert decode(field, encode(decode(field, value))) == expected
    assert decode(field, None) == (
        () if field.type in {"string_array", "multi_enum", "multi_url"} else None
    )


@pytest.mark.parametrize(
    ("kind", "config", "value"),
    [
        ("integer", {}, True),
        ("integer", {}, 2**63),
        ("currency", {}, 1.25),
        ("currency", {}, "1e2"),
        ("decimal", {}, "NaN"),
        ("decimal", {}, "Infinity"),
        ("decimal", {"precision": 2}, "1.234"),
        ("currency", {"min": "0", "max": "10"}, "11"),
        ("duration", {}, True),
        ("duration", {}, -1),
        ("duration", {}, "60"),
        ("duration", {}, DURATION_MAX_SECONDS + 1),
        ("duration", {}, 1.5),
        ("short_text", {"maxLength": 3}, "four"),
        ("short_text", {"minLength": 2}, "a"),
        ("enum", {"options": ["new"]}, "other"),
        ("multi_enum", {"options": ["a"]}, ["a", "other"]),
        ("string_array", {}, ["a", None]),
        ("string_array", {}, "not-an-array"),
        ("string_array", {"minItems": 1}, []),
        ("url", {}, "javascript:alert(1)"),
        ("multi_url", {}, ["file:///etc/passwd"]),
    ],
)
def test_invalid_values_fail_without_lossy_coercion(
    kind: str, config: dict[str, object], value: object
) -> None:
    with pytest.raises(ValueValidationError):
        decode(_definition(kind, config).field("value"), value)


@pytest.mark.parametrize(
    ("kind", "config"),
    [
        ("currency", {"currency": "rub"}),
        ("currency", {"min": 0.1}),
        ("decimal", {"min": "2", "max": "1"}),
        ("decimal", {"precision": 13}),
        ("duration", {"max": -1}),
        ("short_text", {"minLength": 5, "maxLength": 4}),
        ("enum", {"options": []}),
        ("enum", {"options": ["a", "a"]}),
        ("enum", {"options": [{"key": "a", "label": "A", "color": "red"}]}),
        ("enum", {"options": ["a"], "allowCustomOptions": "yes"}),
        ("string_array", {"maxItems": 1001}),
        ("boolean", {"expression": "true"}),
    ],
)
def test_unsupported_config_is_not_silently_ignored(
    kind: str, config: dict[str, object]
) -> None:
    with pytest.raises(DefinitionError):
        _definition(kind, config)


def test_options_are_normalized_without_mutating_authoring_input() -> None:
    raw: dict[str, object] = {
        "options": ["first", {"key": "second", "label": " Second ", "color": "#ABCDEF"}]
    }
    before = deepcopy(raw)
    config = normalize_config("enum", raw)
    assert raw == before
    assert config["options"] == [
        {"key": "first", "label": "first", "color": "#607d8b"},
        {"key": "second", "label": "Second", "color": "#abcdef"},
    ]


def test_enum_custom_option_capability_is_preserved() -> None:
    config = normalize_config(
        "enum", {"options": ["first"], "allowCustomOptions": True}
    )
    assert config["allowCustomOptions"] is True


def test_arrays_normalize_null_to_empty_and_never_borrow_input_list() -> None:
    field = _definition("string_array").field("value")
    values = ["a"]
    decoded = decode(field, values)
    values.append("b")
    assert decoded == ("a",)
    assert encode(decoded) == ["a"]
    assert decode(field, []) == ()
    assert decode(field, None) == (
        () if field.type in {"string_array", "multi_enum", "multi_url"} else None
    )


def test_default_is_validated_at_metadata_boundary() -> None:
    with pytest.raises(DefinitionError):
        parse_definition(
            business_definition(
                {
                    "type": "enum",
                    "config": {"options": ["a"]},
                    "defaultValue": "invalid",
                }
            )
        )
    with pytest.raises(DefinitionError):
        parse_definition(
            business_definition(
                {"type": "integer", "required": True, "defaultValue": None}
            )
        )


def test_native_array_and_currency_ddl_has_checks_not_json_storage() -> None:
    raw = business_definition({"type": "multi_enum", "config": {"options": ["a", "b"]}})
    fields = cast("dict[str, object]", raw["fields"])
    fields["price"] = {"type": "currency", "config": {"precision": 2, "min": "0"}}
    fields["elapsed"] = {"type": "duration"}
    sql = str(
        CreateTable(record_table(parse_definition(raw))).compile(
            dialect=postgresql.dialect()
        )
    )
    assert "TEXT[]" in sql
    assert "NUMERIC" in sql
    assert "BIGINT" in sql
    assert "<@ ARRAY['a', 'b']" in sql
    assert "cardinality" in sql
    assert "scale(price) <= 2" in sql
    assert "JSON" not in sql


def test_array_eq_and_null_supported_but_membership_not_reinterpreted() -> None:
    definition = _definition("multi_enum", {"options": ["a"]})
    parsed = parse_filters(
        [{"field": "value", "op": "eq", "value": list[str]()}], definition
    )
    assert isinstance(parsed[0], EqFilter)
    assert parsed[0].value == ()
    assert parse_filters([{"field": "value", "op": "is_null"}], definition)
    with pytest.raises(ValueValidationError):
        parse_filters([{"field": "value", "op": "in", "value": [["a"]]}], definition)


def test_added_defaults_preserve_old_ids_and_are_in_preview() -> None:
    raw = business_definition({"type": "integer"})
    existing = parse_definition(raw)
    added = deepcopy(raw)
    cast("dict[str, object]", added["fields"])["flag"] = {
        "type": "boolean",
        "required": True,
        "defaultValue": False,
    }
    candidate = parse_definition(added)
    change = plan_changes(existing, candidate)
    assert change.definition.id == existing.id
    assert change.definition.field("value").id == existing.field("value").id
    assert change.additions[0].has_default
    assert change.additions[0].default is False
    plan = prepare_plan(
        [existing], [candidate], {record_table(existing).name}, SystemCatalogue()
    )
    summary = plan.payload()
    assert summary["baseRevision"] == source_digest([existing])
    assert summary["sourceDigest"] == source_digest([parse_definition(added)])
    changes = cast("list[dict[str, object]]", summary["changes"])
    assert changes[0]["backfillDefaults"] == ["flag"]


def test_archive_preserves_column_identity_and_removes_not_null() -> None:
    raw = business_definition({"type": "integer", "required": True})
    existing = parse_definition(raw)
    changed = deepcopy(raw)
    cast("dict[str, dict[str, object]]", changed["fields"])["value"]["archived"] = True
    change = plan_changes(existing, parse_definition(changed))
    field = change.definition.field("value")
    assert field.id == existing.field("value").id
    assert field.archived
    assert record_table(change.definition).c.value.nullable
    with pytest.raises(ValueValidationError):
        RecordWriteAccess().check(change.definition, "update", {"value": 1})
    with pytest.raises(ValueValidationError):
        parse_filters([{"field": "value", "op": "is_null"}], change.definition)


def test_system_base_indexes_cannot_be_removed_but_extensions_can_add_indexes() -> None:
    raw = business_definition({"type": "integer"})
    raw["persistence"] = "system"
    raw["indexes"] = [{"key": "nameUnique", "fields": ["name"], "unique": True}]
    original = parse_definition(raw)
    candidate = deepcopy(raw)
    cast("list[object]", candidate["indexes"]).append(
        {"key": "valueIndex", "fields": ["value"]}
    )
    SystemCatalogue([original]).validate(parse_definition(candidate))
    candidate["indexes"] = []
    with pytest.raises(DefinitionError):
        SystemCatalogue([original]).validate(parse_definition(candidate))


def test_api_only_is_not_a_hidden_storage_mode_or_security_bypass() -> None:
    definition = parse_definition(
        business_definition({"type": "integer", "editability": "api_only"})
    )
    RecordWriteAccess().check(definition, "update", {"value": 1})
    schema = field_schema(definition.field("value"))
    assert schema.get("readOnly") is not True
    protected = parse_definition(
        business_definition({"type": "integer", "editability": "read_only"})
    )
    with pytest.raises(ValueValidationError):
        RecordWriteAccess().check(protected, "update", {"value": 1})


def test_wire_schema_does_not_encode_decimal_as_number() -> None:
    field = parse_definition(
        business_definition(
            {
                "type": "currency",
                "required": True,
                "config": {"currency": "USD", "precision": 2},
            }
        )
    ).field("value")
    schema = field_schema(field)
    assert schema["type"] == "string"
    assert schema["x-currency"] == "USD"
    assert schema["x-precision"] == CONFIGURED_DECIMAL_PLACES


def test_field_delete_requires_archive_and_exact_stable_id_confirmation() -> None:
    raw = business_definition({"type": "integer"})
    old = parse_definition(raw)
    candidate = deepcopy(raw)
    del cast("dict[str, object]", candidate["fields"])["value"]
    with pytest.raises(DefinitionError):
        plan_changes(old, parse_definition(candidate))
    archived_source = deepcopy(raw)
    cast("dict[str, dict[str, object]]", archived_source["fields"])["value"][
        "archived"
    ] = True
    archived = plan_changes(old, parse_definition(archived_source)).definition
    with pytest.raises(DefinitionError):
        plan_changes(archived, parse_definition(candidate))
    deletion = plan_changes(
        archived,
        parse_definition(candidate),
        confirmed_field_ids=frozenset({archived.field("value").id}),
    )
    assert deletion.deletions == (archived.field("value"),)


def test_type_changes_and_archived_title_remain_forbidden() -> None:
    raw = business_definition({"type": "integer"})
    old = parse_definition(raw)
    candidate = business_definition({"type": "short_text"})
    with pytest.raises(DefinitionError):
        plan_changes(old, parse_definition(candidate))
    candidate = deepcopy(raw)
    cast("dict[str, dict[str, object]]", candidate["fields"])["name"]["archived"] = True
    with pytest.raises(DefinitionError):
        parse_definition(candidate)


def test_currency_wire_representation_stays_plain_for_small_values() -> None:
    field = _definition("currency").field("value")
    assert encode(decode(field, "0.0000001")) == "0.0000001"
    assert decode(field, encode(decode(field, "0.0000001"))) == Decimal("0.0000001")


@pytest.mark.parametrize(
    ("kind", "pattern"),
    [
        ("date", "dd.mm.yyyy"),
        ("date", "dd mmmm yyyy"),
        ("datetime", "dd mmm yyyy, HH:mm"),
        ("datetime", "yyyy-mm-dd HH:mm"),
    ],
)
def test_date_presentation_configuration(kind: str, pattern: str) -> None:
    config = {"displayFormat": pattern, "relativeDisplay": True}
    assert normalize_config(kind, config) == config


@pytest.mark.parametrize(
    "config",
    [
        {"displayFormat": "dd.mm.yyyy, HH:mm:ss"},
        {"displayFormat": "dd.mm.yyyy"},
        {"displayFormat": "yyyy mm mm HH:mm"},
        {"relativeDisplay": "true"},
    ],
)
def test_invalid_datetime_presentation_configuration(config: dict[str, object]) -> None:
    with pytest.raises(DefinitionError):
        normalize_config("datetime", config)
