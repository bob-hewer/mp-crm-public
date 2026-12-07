"""Generated metadata defaults to immutable, stored values."""

import pytest

from mp_crm.fields.json_schema import field_schema
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError


def definition(field: dict[str, object]) -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "GeneratedValueCase",
        "titleField": "name",
        "fields": {"name": {"type": "short_text"}, "generated": field},
    }


@pytest.mark.parametrize(
    ("kind", "config"),
    [
        ("uuid", {"version": 4, "unique": True}),
        ("auto_number", {"prefix": "", "suffix": "", "digits": 6, "start": 1}),
    ],
)
def test_generated_metadata_is_read_only(kind: str, config: dict[str, object]) -> None:
    ready = parse_definition(definition({"type": kind})).field("generated")
    assert ready.config == config
    assert ready.storage == "column"
    assert ready.effective_editability == "read_only"
    assert not ready.potentially_editable
    assert not ready.api_write
    assert not ready.inline_editable
    assert field_schema(ready)["readOnly"] is True


@pytest.mark.parametrize(
    "field",
    [
        {"type": "uuid", "config": {"version": 3}},
        {"type": "uuid", "config": {"unique": 1}},
        {"type": "auto_number", "defaultValue": "001"},
        {"type": "auto_number", "config": {"digits": 0}},
        {"type": "auto_number", "config": {"digits": 20}},
        {"type": "auto_number", "config": {"start": -1}},
        {"type": "auto_number", "config": {"start": 2**53}},
    ],
)
def test_generated_metadata_rejects_invalid_settings(field: dict[str, object]) -> None:
    with pytest.raises(DefinitionError):
        parse_definition(definition(field))


def test_expression_is_a_stored_calculation_with_a_default_number() -> None:
    field = parse_definition(definition({"type": "expression"})).field("generated")
    assert field.computed
    assert not field.virtual
    assert field.calculation is not None
    assert field.calculation.template is not None
    assert field.calculation.template.start == 1
    assert [tag.kind for tag in field.calculation.template.tags] == ["number"]
