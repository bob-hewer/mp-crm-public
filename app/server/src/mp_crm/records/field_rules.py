"""Field rules reuse validated record-local filters and the snapshot matcher."""

import re
from collections.abc import Mapping
from dataclasses import replace

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.codec import decode, encode
from mp_crm.records.dynamic_values import dynamic_operand
from mp_crm.records.errors import (
    RecordError,
    RequiredFieldError,
    ValueValidationError,
    fail_definition,
    value_error,
)
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.filter_matcher import matches_filters
from mp_crm.records.filters import (
    DynamicFilter,
    RecordFilter,
    RelationFilter,
    iter_filters,
    parse_filters,
)
from mp_crm.records.models import ObjectDefinition, ScalarValue

RULE_KEYS = frozenset({"required", "visible", "editable"})
RULE_SOURCE_TYPES = frozenset(
    {
        "short_text",
        "long_text",
        "url",
        "email",
        "phone",
        "enum",
        "integer",
        "decimal",
        "currency",
        "boolean",
        "date",
        "datetime",
        "duration",
    }
)


def parse_field_rules(raw: object) -> dict[str, object]:
    if not is_string_object(raw) or set(raw) - RULE_KEYS:
        fail_definition("Field rules allow only required, visible and editable filters")
    return dict(raw)


def validate_field_rules(definition: ObjectDefinition) -> None:
    for field in definition.fields:
        if not field.rules or field.archived:
            continue
        if field.type in {"relation", "relation_many"}:
            fail_definition("Relation field rules are not supported")
        if (field.computed or field.generated) and set(field.rules) - {"visible"}:
            fail_definition("Computed and generated fields support only a visible rule")
        for raw in field.rules.values():
            try:
                _validate_literal_format(raw, definition)
                parsed = parse_filters(raw, definition)
                if not parsed:
                    fail_definition("A field rule requires a non-empty filter")
                for condition in iter_filters(parsed):
                    _validate_rule_sources(condition, definition)
            except RecordError as error:
                fail_definition(f"Invalid rule for field '{field.key}': {error}")


def rule_dependencies(condition: RecordFilter) -> tuple[str, ...]:
    return (
        (condition.field, *condition.operand.paths)
        if isinstance(condition, DynamicFilter)
        else (condition.field,)
    )


def _validate_rule_sources(
    condition: RecordFilter, definition: ObjectDefinition
) -> None:
    if isinstance(condition, RelationFilter) or (
        isinstance(condition, DynamicFilter) and condition.operand.context
    ):
        fail_definition("Field rules require values from the current record")
    for key in rule_dependencies(condition):
        if "." in key:
            fail_definition("Field rules require scalar fields on the current record")
        field = readable_field(definition, key)
        if field.computed or field.archived or field.type not in RULE_SOURCE_TYPES:
            fail_definition("Field rules require active scalar fields")


def _validate_literal_format(raw: object, definition: ObjectDefinition) -> None:  # noqa: C901
    """The portable rule subset uses canonical scalar wire representations."""
    if not is_object_array(raw):
        return
    for item in raw:
        if not is_string_object(item):
            continue
        if "logic" in item:
            _validate_literal_format(item.get("filters"), definition)
            continue
        key = item.get("field")
        if not isinstance(key, str) or "value" not in item:
            continue
        field = readable_field(definition, key)
        value = item["value"]
        if dynamic_operand(value) is not None:
            continue
        operands = value if is_object_array(value) else [value]
        for operand in operands:
            if field.type in {"decimal", "currency"} and (
                not isinstance(operand, str)
                or not re.fullmatch(r"-?[0-9]+(?:\.[0-9]+)?", operand)
            ):
                fail_definition(
                    "Field rule decimals require plain exact decimal strings"
                )
            if field.type == "date" and (
                not isinstance(operand, str)
                or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", operand)
            ):
                fail_definition("Field rule dates require YYYY-MM-DD")
            if field.type == "datetime" and (
                not isinstance(operand, str)
                or not re.fullmatch(
                    r"\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):\d{2}:\d{2}"
                    r"(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})",
                    operand,
                )
            ):
                fail_definition(
                    "Field rule datetimes require ISO timestamps with timezone"
                )


def rule_matches(
    raw: object, values: Mapping[str, ScalarValue], definition: ObjectDefinition
) -> bool:
    return matches_filters(
        parse_filters(raw, definition),
        {key: encode(value) for key, value in values.items()},
        definition,
    )


def validate_rule_values(  # noqa: PLR0913 - Known values and symbolic publication inputs.
    definition: ObjectDefinition,
    values: Mapping[str, ScalarValue],
    supplied: Mapping[str, ScalarValue],
    *,
    before: Mapping[str, ScalarValue] | None = None,
    required_fields: frozenset[str] | None = None,
    unresolved: frozenset[str] = frozenset(),
    unchanged_invalid_contacts: frozenset[str] = frozenset(),
) -> None:
    errors = rule_value_errors(
        definition,
        values,
        supplied,
        before=before,
        required_fields=required_fields,
        unresolved=unresolved,
        unchanged_invalid_contacts=unchanged_invalid_contacts,
    )
    if errors:
        raise errors[0]


def rule_value_errors(  # noqa: PLR0913 - Known values and symbolic publication inputs.
    definition: ObjectDefinition,
    values: Mapping[str, ScalarValue],
    supplied: Mapping[str, ScalarValue],
    *,
    before: Mapping[str, ScalarValue] | None = None,
    required_fields: frozenset[str] | None = None,
    unresolved: frozenset[str] = frozenset(),
    unchanged_invalid_contacts: frozenset[str] = frozenset(),
) -> tuple[ValueValidationError, ...]:
    errors: list[ValueValidationError] = []
    for field in definition.fields:
        if field.archived or field.computed or not field.rules:
            continue
        if field.key in unresolved or any(
            any(key in unresolved for key in rule_dependencies(condition))
            for raw in field.rules.values()
            for condition in iter_filters(parse_filters(raw, definition))
        ):
            continue
        if (
            field.key in supplied
            and (before is None or supplied[field.key] != before.get(field.key))
            and "editable" in field.rules
            and (field.editability != "read_only")
            == rule_matches(field.rules["editable"], values, definition)
        ):
            errors.append(
                value_error(
                    f"Field '{field.key}' is not editable under its current rule"
                )
            )
        if (
            "required" in field.rules
            and field.key not in unchanged_invalid_contacts
            and (required_fields is None or field.key in required_fields)
            and field.required
            != rule_matches(field.rules["required"], values, definition)
        ):
            try:
                decode(
                    replace(field, required=True, rules={}),
                    encode(values.get(field.key)),
                )
            except RecordError:
                errors.append(RequiredFieldError(field.key, conditional=True))
    return tuple(errors)
