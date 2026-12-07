"""Generated metadata defaults to immutable, stored values."""

from typing import cast

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.fields.json_schema import field_schema
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError
from mp_crm.records.schema_plan import prepare_plan
from mp_crm.records.system_catalogue import SystemCatalogue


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


@pytest.mark.parametrize(
    ("source", "tags", "expected"),
    [
        ("([@number]+2)/3", [{"id": "number", "kind": "number"}], "decimal"),
        ("ROUND(SUM(2;3)/2;2)", [], "decimal"),
        (
            "[@prefix]{{ ROUND([@number]/3;2) }}",
            [
                {"id": "prefix", "kind": "text", "text": "PRJ-"},
                {"id": "number", "kind": "number"},
            ],
            "short_text",
        ),
    ],
)
def test_excel_expression_infers_its_storage_type(
    source: str, tags: list[dict[str, object]], expected: str
) -> None:
    record = parse_definition(
        definition(
            {
                "type": "expression",
                "config": {"source": source, "tags": tags},
            }
        )
    )
    catalog = CalculationCatalogue((record,))
    assert catalog.field(record.key, "generated").value_type == expected


def test_published_calculation_blocks_retyping_its_expression_source() -> None:
    applied = definition({"type": "expression"})
    fields = cast("dict[str, object]", applied["fields"])
    fields["consumer"] = {
        "type": "short_text",
        "formula": {"enabled": True, "expression": "generated"},
    }
    candidate = definition(
        {
            "type": "expression",
            "config": {
                "source": "[@number]*2",
                "archivePrevious": "generatedShortText",
            },
        }
    )
    updated = cast("dict[str, object]", candidate["fields"])
    updated["generatedShortText"] = {
        "type": "short_text",
        "editability": "read_only",
        "api": {"write": False},
    }
    # Removing a dependency in the same submission cannot bypass migration review.
    updated["consumer"] = {"type": "short_text"}
    with pytest.raises(
        DefinitionError, match=r"is used by GeneratedValueCase.consumer"
    ):
        prepare_plan(
            (parse_definition(applied),),
            (parse_definition(candidate),),
            set(),
            SystemCatalogue(()),
        )
