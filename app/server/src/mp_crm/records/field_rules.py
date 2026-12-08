"""Field rules reuse validated record-local filters and the snapshot matcher."""

import re
from collections.abc import Iterator, Mapping
from dataclasses import dataclass, replace
from dataclasses import field as dataclass_field
from typing import Literal, Self

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.catalogue import ARRAY_TYPES, RELATION_TYPES
from mp_crm.fields.value_presence import is_empty_value
from mp_crm.records.codec import decode, encode
from mp_crm.records.dynamic_values import dynamic_operand
from mp_crm.records.errors import (
    FieldFailure,
    FieldValidationDefinitionError,
    LocalizedValidationError,
    RecordError,
    RequiredFieldError,
    ValidationRuleError,
    fail_definition,
    require_valid_fields,
)
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.filter_matcher import matches_filters
from mp_crm.records.filters import (
    TASK_RESOURCE_OPERATORS,
    DynamicFilter,
    FieldRuleScope,
    FilterNode,
    RecordFilter,
    RelationFilter,
    iter_filters,
    parse_filters,
)
from mp_crm.records.models import FieldDefinition, ObjectDefinition, ScalarValue

MAX_VALIDATION_MESSAGE = 512
RULE_KEYS = frozenset({"required", "visible", "editable", "validation"})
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
VALIDATION_SOURCE_TYPES = (
    RULE_SOURCE_TYPES | (ARRAY_TYPES - {"attachments"}) | RELATION_TYPES
)


@dataclass(frozen=True, slots=True)
class RelationWriteScope:
    """Changed edges for a full record save or an isolated relation mutation."""

    changed: frozenset[str]
    edges_only: bool = False
    inverse: dict[str, str] = dataclass_field(default_factory=dict[str, str])


def has_validation(definition: ObjectDefinition) -> bool:
    return any(
        "validation" in field.rules or has_relation_write_rule(field)
        for field in definition.fields
        if not field.archived
    )


def has_relation_write_rule(field: FieldDefinition) -> bool:
    return field.type in RELATION_TYPES and (
        "required" in field.rules or "editable" in field.rules
    )


def presentation_rules(field: FieldDefinition) -> Iterator[tuple[str, object]]:
    """Only these predicates and their scalar dependencies travel to the browser."""
    return ((key, raw) for key, raw in field.rules.items() if key != "validation")


def parse_field_rules(raw: object) -> dict[str, object]:
    if not is_string_object(raw) or set(raw) - RULE_KEYS:
        fail_definition("Unknown field rule")
    return dict(raw)


def validate_field_rules(definition: ObjectDefinition) -> None:
    for field in definition.fields:
        if not field.rules or field.archived:
            continue
        if (field.computed or field.generated) and set(field.rules) - {"visible"}:
            fail_definition("Computed and generated fields support only a visible rule")
        for kind, raw in field.rules.items():
            try:
                if kind == "validation":
                    _validate_field_predicate(raw, field, definition)
                else:
                    validate_owner_filters(raw, definition, allow_left=True)
            except RecordError as error:
                if kind == "validation":
                    raise FieldValidationDefinitionError(
                        field.key, str(error)
                    ) from error
                fail_definition(f"Invalid rule for field '{field.key}': {error}")


def _validate_field_predicate(
    raw: object, field: FieldDefinition, definition: ObjectDefinition
) -> None:
    spec = validation_settings(raw)
    if spec.related_object:
        if field.type not in RELATION_TYPES:
            fail_definition("Validating linked records requires a relation field")
        if spec.on_enter is not None:
            validate_owner_filters(spec.on_enter, definition, allow_left=True)
        # The linked definition is resolved after the entire graph
        # has been assembled, including a newly published object.
    else:
        validate_owner_filters(spec.invalid_when, definition, owner=field.key)


def validate_owner_filters(
    raw: object,
    definition: ObjectDefinition,
    *,
    owner: str | None = None,
    allow_left: bool = False,
) -> None:
    for condition in iter_filters(
        rule_filters(raw, definition, subject=owner, allow_left=allow_left)
    ):
        _validate_rule_sources(condition, definition, owner=owner)


def rule_filters(
    raw: object,
    definition: ObjectDefinition,
    *,
    owner: ObjectDefinition | None = None,
    subject: str | None = None,
    allow_left: bool = False,
) -> tuple[FilterNode, ...]:
    _validate_literal_format(raw, definition, allow_owner=owner is not None)
    scope = FieldRuleScope(owner, subject) if allow_left or owner or subject else None
    parsed = parse_filters(raw, definition, rule_scope=scope)
    if not parsed:
        fail_definition("A field rule requires a non-empty filter")
    return parsed


@dataclass(frozen=True, slots=True)
class FieldValidationRule:
    invalid_when: object
    message: str
    related_object: str | None
    on_enter: object | None


def validation_settings(raw: object) -> FieldValidationRule:
    if (
        not is_string_object(raw)
        or not {"invalidWhen", "message"} <= set(raw)
        or set(raw) - {"invalidWhen", "message", "relatedObject", "onEnter"}
    ):
        fail_definition(
            "Field validation requires invalidWhen conditions and a rejection message"
        )
    related = raw.get("relatedObject")
    if "relatedObject" in raw and (not isinstance(related, str) or not related):
        fail_definition("Linked record validation requires a target object")
    if "onEnter" in raw and (
        not related or not is_object_array(raw["onEnter"]) or not raw["onEnter"]
    ):
        fail_definition(
            "onEnter requires a related object and a non-empty owner filter"
        )
    message = raw["message"]
    if (
        not isinstance(message, str)
        or not 1 <= len(message.strip()) <= MAX_VALIDATION_MESSAGE
    ):
        fail_definition(
            "Field validation requires a rejection message of 1 to 512 characters"
        )
    return FieldValidationRule(
        raw["invalidWhen"],
        message.strip(),
        related if isinstance(related, str) else None,
        raw.get("onEnter"),
    )


def rule_dependencies(condition: RecordFilter) -> tuple[str, ...]:
    left = condition.left.paths if condition.left is not None else ()
    right = condition.operand.paths if isinstance(condition, DynamicFilter) else ()
    return (condition.field, *left, *right)


def _validate_rule_sources(
    condition: RecordFilter, definition: ObjectDefinition, *, owner: str | None = None
) -> None:
    if owner is not None and condition.field != owner:
        fail_definition(f"Every invalidWhen condition must compare the field '{owner}'")
    if isinstance(condition, RelationFilter) and condition.operator in (
        *TASK_RESOURCE_OPERATORS,
        "has_blocking",
    ):
        fail_definition("Field validation cannot use task graph predicates")
    if (owner is None and isinstance(condition, RelationFilter)) or (
        isinstance(condition, DynamicFilter) and condition.operand.context
    ):
        fail_definition("Field rules require values from the current record")
    for key in rule_dependencies(condition):
        if owner is not None and "." in key:
            if readable_field(definition, key.split(".")[0]).type != "relation":
                fail_definition("Field validation requires a to-one relation source")
            continue
        if "." in key:
            fail_definition("Field rules require scalar fields on the current record")
        field = readable_field(definition, key)
        if (
            field.computed
            or field.archived
            or field.type
            not in (RULE_SOURCE_TYPES if owner is None else VALIDATION_SOURCE_TYPES)
            or (owner is not None and field.storage == "envelope")
        ):
            fail_definition("Field rules require active scalar fields")


def _validate_literal_format(  # noqa: C901 - canonical literal encodings for each scalar type.
    raw: object, definition: ObjectDefinition, *, allow_owner: bool = False
) -> None:
    """The portable rule subset uses canonical scalar wire representations."""
    if not is_object_array(raw):
        return
    for item in raw:
        if not is_string_object(item):
            continue
        if "logic" in item:
            _validate_literal_format(
                item.get("filters"), definition, allow_owner=allow_owner
            )
            continue
        key = item.get("field")
        if not isinstance(key, str) or "value" not in item:
            continue
        field = readable_field(definition, key)
        value = item["value"]
        if dynamic_operand(value, allow_owner=allow_owner) is not None:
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
        parse_filters(raw, definition, rule_scope=FieldRuleScope()),
        {key: encode(value) for key, value in values.items()},
        definition,
    )


def effective_rule_flag(
    field: FieldDefinition,
    kind: Literal["editable", "required"],
    values: Mapping[str, object],
    definition: ObjectDefinition,
) -> bool:
    baseline = (
        field.required if kind == "required" else field.editability != "read_only"
    )
    return baseline != matches_filters(
        parse_filters(field.rules[kind], definition, rule_scope=FieldRuleScope()),
        values,
        definition,
    )


@dataclass(frozen=True, slots=True)
class RelationRuleState:
    field: str
    required: bool
    editable: bool

    @classmethod
    def resolve(
        cls,
        field: FieldDefinition,
        snapshot: Mapping[str, object],
        definition: ObjectDefinition,
    ) -> Self:
        # Unconditional flags are enforced independently by the ordinary link guards.
        return cls(
            field.key,
            "required" in field.rules
            and effective_rule_flag(field, "required", snapshot, definition),
            "editable" not in field.rules
            or effective_rule_flag(field, "editable", snapshot, definition),
        )

    def failures(
        self, *, present: bool, edited: bool, inverse: str | None = None
    ) -> Iterator[FieldFailure]:
        if edited and not self.editable:
            yield (
                LocalizedValidationError(
                    "apiValidationReadOnlyInverseRelation",
                    "The related record's rule forbids changing this link",
                    field=inverse,
                )
                if inverse
                else ValidationRuleError(
                    "is not editable under its current rule", field=self.field
                )
            )
        if self.required and not present:
            yield (
                LocalizedValidationError(
                    "apiValidationRequiredInverseRelation",
                    "The related record requires this link",
                    field=inverse,
                )
                if inverse
                else RequiredFieldError(self.field, conditional=True, relation=True)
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
    require_valid_fields(errors)


def rule_value_errors(  # noqa: PLR0913 - Known values and symbolic publication inputs.
    definition: ObjectDefinition,
    values: Mapping[str, ScalarValue],
    supplied: Mapping[str, ScalarValue],
    *,
    before: Mapping[str, ScalarValue] | None = None,
    relation_values: Mapping[str, object] | None = None,
    required_fields: frozenset[str] | None = None,
    unresolved: frozenset[str] = frozenset(),
    unchanged_invalid_contacts: frozenset[str] = frozenset(),
) -> tuple[FieldFailure, ...]:
    errors: list[FieldFailure] = []
    snapshot = {key: encode(value) for key, value in values.items()}
    for field in definition.fields:
        if (
            field.archived
            or field.computed
            or not field.rules
            or (field.type in RELATION_TYPES and relation_values is None)
        ):
            continue
        if field.key in unresolved or any(
            any(key in unresolved for key in rule_dependencies(condition))
            for _, raw in presentation_rules(field)
            for condition in iter_filters(
                parse_filters(raw, definition, rule_scope=FieldRuleScope())
            )
        ):
            continue
        if field.type in RELATION_TYPES and relation_values is not None:
            present = not is_empty_value(relation_values.get(field.key))
            errors.extend(
                RelationRuleState.resolve(field, snapshot, definition).failures(
                    present=present, edited=present
                )
            )
            continue
        if (
            field.key in supplied
            and (before is None or supplied[field.key] != before.get(field.key))
            and "editable" in field.rules
            and not effective_rule_flag(field, "editable", snapshot, definition)
        ):
            errors.append(
                ValidationRuleError(
                    "is not editable under its current rule", field=field.key
                )
            )
        if (
            "required" in field.rules
            and field.key not in unchanged_invalid_contacts
            and (required_fields is None or field.key in required_fields)
            and effective_rule_flag(field, "required", snapshot, definition)
        ):
            try:
                decode(
                    replace(field, required=True, rules={}),
                    encode(values.get(field.key)),
                )
            except RecordError:
                errors.append(RequiredFieldError(field.key, conditional=True))
    return tuple(errors)
