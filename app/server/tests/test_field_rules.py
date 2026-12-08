"""Shared filter conformance and canonical field-rule enforcement."""

from __future__ import annotations

import json
from dataclasses import replace
from pathlib import Path
from typing import cast

import pytest

from mp_crm.records.codec import decode
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import (
    DefinitionError,
    FieldValidationDefinitionError,
    RecordFieldsValidationError,
    ValueValidationError,
)
from mp_crm.records.field_rules import rule_matches, validate_rule_values
from mp_crm.records.field_validation_metadata import validate_validation_paths
from mp_crm.records.value_preparation import prepare_create_values
from mp_crm.relations.graph import RelationGraph

SHARED = cast(
    "dict[str, object]",
    json.loads(
        (
            Path(__file__).parents[2] / "client/tests/fixtures/field-rule-cases.json"
        ).read_text(encoding="utf-8")
    ),
)
CASES = cast("list[dict[str, object]]", SHARED["cases"])


def source(rules: object) -> dict[str, object]:
    fields = cast("dict[str, dict[str, object]]", SHARED["fields"])
    return {
        "formatVersion": 2,
        "key": "RuleCheck",
        "titleField": "name",
        "fields": {**fields, "probe": {"type": "short_text", "rules": rules}},
    }


@pytest.mark.parametrize("case", CASES, ids=[str(item["name"]) for item in CASES])
def test_shared_literal_rule_conformance(case: dict[str, object]) -> None:
    if case.get("valid") is False:
        with pytest.raises(DefinitionError):
            parse_definition(source({"visible": case["filters"]}))
        return
    definition = parse_definition(source({"visible": case["filters"]}))
    raw = cast("dict[str, object]", case["values"])
    values = {key: decode(definition.field(key), value) for key, value in raw.items()}
    assert rule_matches(case["filters"], values, definition) is case["match"]


def test_rules_validate_merged_values_and_preserve_unchanged_readonly_values() -> None:
    condition = [{"field": "flag", "op": "eq", "value": True}]
    definition = parse_definition(
        source({"required": condition, "editable": condition})
    )
    definition = replace(
        definition,
        fields=tuple(
            replace(field, editability="read_only") if field.key == "probe" else field
            for field in definition.fields
        ),
    )
    with pytest.raises(ValueValidationError, match="Required field"):
        validate_rule_values(
            definition,
            {"flag": True, "probe": None},
            {"flag": True},
            before={"flag": False, "probe": None},
        )
    with pytest.raises(ValueValidationError, match="not editable"):
        validate_rule_values(
            definition,
            {"flag": False, "probe": "Changed"},
            {"probe": "Changed"},
            before={"flag": False, "probe": "Saved"},
        )
    validate_rule_values(
        definition, {"flag": True, "probe": "Filled"}, {"flag": True, "probe": "Filled"}
    )
    validate_rule_values(
        definition,
        {"flag": False, "probe": "Saved"},
        {"probe": "Saved"},
        before={"flag": False, "probe": "Saved"},
    )
    validate_rule_values(
        definition,
        {"flag": True, "probe": None},
        {"flag": True},
        required_fields=frozenset({"name", "flag"}),
    )


@pytest.mark.parametrize("baseline", [False, True])
@pytest.mark.parametrize("matched", [False, True])
def test_required_rule_toggles_baseline(*, baseline: bool, matched: bool) -> None:
    document = source({"required": [{"field": "flag", "op": "eq", "value": True}]})
    fields = cast("dict[str, dict[str, object]]", document["fields"])
    fields["probe"]["required"] = baseline
    fields["probe"]["hidden"] = True
    definition = parse_definition(document)
    assert definition.field("probe").hidden is True
    assert definition.field("name").hidden is False
    assert decode(definition.field("probe"), None) is None
    if baseline != matched:
        with pytest.raises(ValueValidationError, match="Required field"):
            validate_rule_values(definition, {"flag": matched, "probe": None}, {})
    else:
        validate_rule_values(definition, {"flag": matched, "probe": None}, {})


def test_hidden_is_strict_boolean() -> None:
    document = source({})
    fields = cast("dict[str, dict[str, object]]", document["fields"])
    fields["probe"]["hidden"] = "false"
    with pytest.raises(DefinitionError, match="hidden must be boolean"):
        parse_definition(document)


def test_validation_rejects_an_empty_diagnostic_or_predicate_at_publication() -> None:
    condition = [{"field": "probe", "op": "eq", "value": "Forbidden"}]
    for filters, message in [(condition, "  "), ([], "Choose a flag")]:
        with pytest.raises(FieldValidationDefinitionError) as rejected:
            parse_definition(
                source({"validation": {"invalidWhen": filters, "message": message}})
            )
        assert rejected.value.field == "rules.validation"
        assert rejected.value.fields == ("probe",)
        assert rejected.value.message_details()["values"] == [str(rejected.value)]


def test_validation_resolves_related_source_fields_before_publication() -> None:
    document = source({})
    fields = cast("dict[str, dict[str, object]]", document["fields"])
    fields["parent"] = {"type": "relation"}
    document["relations"] = {
        "parent": {
            "kind": "many_to_one",
            "sourceField": "parent",
            "target": "RuleCheck",
        }
    }
    for source_field, valid in (("parent.name", True), ("parent.missing", False)):
        fields["probe"]["rules"] = {
            "validation": {
                "invalidWhen": [
                    {"field": "probe", "op": "eq", "value": {"$field": source_field}}
                ],
                "message": "Choose a distinct name",
            }
        }
        definition = parse_definition(document)
        if valid:
            validate_validation_paths((definition,), RelationGraph((definition,)))
        else:
            with pytest.raises(FieldValidationDefinitionError):
                validate_validation_paths((definition,), RelationGraph((definition,)))


def test_multiple_invalid_fields_preserve_the_owner_and_each_reason() -> None:
    definition = parse_definition(source({}))
    values = prepare_create_values(definition, {"name": [], "flag": "no"})
    with pytest.raises(RecordFieldsValidationError) as rejected:
        values.require()
    assert {(error.field, str(error)) for error in rejected.value.errors} >= {
        ("name", "Field 'name' must be a string"),
        ("flag", "Field 'flag' must be boolean"),
    }


@pytest.mark.parametrize("nested", [False, True])
def test_every_invalid_when_comparison_targets_its_own_field(*, nested: bool) -> None:
    other = {"field": "flag", "op": "eq", "value": True}
    invalid = (
        [
            {
                "logic": "or",
                "filters": [
                    {"field": "probe", "op": "is_null"},
                    {"logic": "and", "filters": [other]},
                ],
            }
        ]
        if nested
        else [other]
    )
    with pytest.raises(
        FieldValidationDefinitionError, match="must compare the field 'probe'"
    ):
        parse_definition(
            source({"validation": {"invalidWhen": invalid, "message": "Check probe"}})
        )


def test_old_validation_polarity_cannot_be_interpreted_as_invalid_when() -> None:
    previous = {"filters": [{"field": "probe", "op": "is_null"}], "message": "Test"}
    with pytest.raises(FieldValidationDefinitionError, match="invalidWhen"):
        parse_definition(source({"validation": previous}))


def test_linked_validation_binds_related_type_path_and_owner_source() -> None:
    document = source({})
    fields = cast("dict[str,dict[str,object]]", document["fields"])
    fields["parent"] = {"type": "relation"}
    document["relations"] = {
        "parent": {
            "kind": "many_to_one",
            "sourceField": "parent",
            "target": "RuleCheck",
        }
    }
    base: dict[str, object] = {
        "relatedObject": "RuleCheck",
        "invalidWhen": [
            {
                "field": "probe",
                "op": "eq",
                "value": {"$field": "name", "$scope": "owner"},
            }
        ],
        "message": "Choose another record",
    }
    fields["parent"]["rules"] = {"validation": base}

    def publish() -> None:
        definition = parse_definition(document)
        validate_validation_paths((definition,), RelationGraph((definition,)))

    publish()
    for invalid_source in (
        "currentRecord.values.parent.name",
        "currentRecord.values.flag",
        "currentRecord.values.missing",
    ):
        fields["parent"]["rules"] = {
            "validation": base
            | {
                "invalidWhen": [
                    {
                        "field": "probe",
                        "op": "eq",
                        "value": "test",
                        "left": {"$expr": invalid_source},
                    }
                ]
            }
        }
        with pytest.raises(FieldValidationDefinitionError):
            publish()
    for change in (
        {"relatedObject": "Missing"},
        {"onEnter": [{"field": "parent", "op": "is_null"}]},
        {
            "invalidWhen": [
                {
                    "field": "name",
                    "op": "eq",
                    "value": {"$field": "flag", "$scope": "owner"},
                }
            ]
        },
        {
            "invalidWhen": [
                {
                    "field": "probe",
                    "op": "eq",
                    "value": {"$field": "parent.name", "$scope": "owner"},
                }
            ]
        },
        {"invalidWhen": [{"field": "parent", "op": "is_null"}]},
        {
            "invalidWhen": [
                {"field": "probe", "op": "eq", "value": {"$field": "missing"}}
            ]
        },
    ):
        fields["parent"]["rules"] = {"validation": base | change}
        with pytest.raises(FieldValidationDefinitionError):
            publish()
    # Ordinary filter/rule contexts do not have a containing-record scope.
    fields["parent"]["rules"] = {
        "validation": {
            "invalidWhen": base["invalidWhen"],
            "message": "No containing record",
        }
    }
    with pytest.raises(FieldValidationDefinitionError):
        publish()


@pytest.mark.parametrize("version", [1, 2])
def test_local_validation_left_expression_reads_only_its_subject(version: int) -> None:
    def document(source_text: str) -> dict[str, object]:
        operand = {
            "$expr": source_text
            if version == 1
            else {"source": source_text, "version": 2}
        }
        return source(
            {
                "validation": {
                    "message": "Test",
                    "invalidWhen": [
                        {
                            "field": "probe",
                            "op": "eq",
                            "value": "prefix-name",
                            "left": operand,
                        }
                    ],
                }
            }
        )

    definition = parse_definition(
        document('concat("prefix-", currentRecord.values.probe)')
    )
    validate_validation_paths((definition,), RelationGraph((definition,)))
    for invalid in ("currentRecord.values.name", '"a constant"'):
        with pytest.raises(FieldValidationDefinitionError):
            parse_definition(document(invalid))
