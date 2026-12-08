"""Typed record list filter parsing and validation."""

from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from dataclasses import field as data_field
from typing import Final, Literal, cast
from uuid import UUID

from mp_crm.calculations.field_value import value_field
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.catalogue import ARRAY_TYPES, CONTACT_TYPES
from mp_crm.records import filter_expression
from mp_crm.records.codec import decode
from mp_crm.records.condition_types import condition_types
from mp_crm.records.dynamic_values import (
    CONTEXT_TYPES,
    DynamicOperand,
    dynamic_operand,
    expression_operand,
    require_compatible,
)
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import (
    AUTHOR_FILTER_OPERATORS,
    AUTHOR_KEYS,
    readable_field,
)
from mp_crm.records.models import FieldDefinition, ObjectDefinition, ScalarValue
from mp_crm.records.predicate_program import PROGRAMS
from mp_crm.relations.models import RecordReference

_MAX_FILTERS: Final = 20
_MAX_TASK_FILTERS: Final = 28  # A 20-condition preset plus a task metric and bucket.
_MAX_IN_VALUES: Final = 100
_MAX_CONTAINS_LENGTH: Final = 500
_MAX_SEARCH_LENGTH: Final = 200
_VALUE_FILTER_KEYS: Final = frozenset({"field", "op", "value"})
_NULL_FILTER_KEYS: Final = frozenset({"field", "op"})
_GROUP_KEYS: Final = frozenset({"logic", "filters"})
_MAX_GROUP_DEPTH: Final = 4
TASK_RESOURCE_TARGETS: Final = {
    "requestedResources": "PlanningResource",
    "requestedPerformers": "Performer",
}
TASK_RESOURCE_OPERATORS: Final = ("has_task_resource", "not_has_task_resource")


type FilterOp = Literal[
    "has",
    "not_has",
    "has_blocking",
    "has_task_resource",
    "not_has_task_resource",
    "eq",
    "ne",
    "lt",
    "lte",
    "gt",
    "gte",
    "contains",
    "not_contains",
    "starts_with",
    "not_starts_with",
    "ends_with",
    "not_ends_with",
    "in",
    "not_in",
    "is_null",
    "is_not_null",
]


@dataclass(frozen=True, slots=True)
class _BaseFilter:
    field: str
    operator: FilterOp
    left: DynamicOperand | None = data_field(default=None, kw_only=True)


@dataclass(frozen=True, slots=True)
class EqFilter(_BaseFilter):
    value: ScalarValue


@dataclass(frozen=True, slots=True)
class ComparisonFilter(_BaseFilter):
    value: ScalarValue


@dataclass(frozen=True, slots=True)
class ContainsFilter(_BaseFilter):
    value: str


@dataclass(frozen=True, slots=True)
class InFilter(_BaseFilter):
    values: tuple[ScalarValue, ...]


@dataclass(frozen=True, slots=True)
class IsNullFilter(_BaseFilter):
    pass


@dataclass(frozen=True, slots=True)
class RelationFilter(_BaseFilter):
    reference: RecordReference | None = None
    references: tuple[RecordReference, ...] = ()

    def single_reference(self) -> RecordReference:
        if self.reference is None:
            fail_value("Missing relation filter reference")
        return self.reference


@dataclass(frozen=True, slots=True)
class DynamicFilter(_BaseFilter):
    operand: DynamicOperand


type RecordFilter = (
    DynamicFilter
    | EqFilter
    | ComparisonFilter
    | ContainsFilter
    | InFilter
    | IsNullFilter
    | RelationFilter
)


@dataclass(frozen=True, slots=True)
class FilterGroup:
    logic: Literal["and", "or"]
    filters: tuple[FilterNode, ...]


type FilterNode = RecordFilter | FilterGroup


@dataclass(frozen=True, slots=True)
class FieldRuleScope:
    """Only field rules evaluate an expression on the left of a condition."""

    owner: ObjectDefinition | None = None
    subject: str | None = None


def parse_filters(
    filters: object | None,
    definition: ObjectDefinition,
    *,
    allow_paths: bool = False,
    rule_scope: FieldRuleScope | None = None,
) -> tuple[FilterNode, ...]:
    """Convert and validate filter payloads into application-safe filter contracts."""
    if filters is None:
        return ()
    if not is_object_array(filters):
        fail_value("filters must be a JSON array")
    parsed = tuple(
        _parse_node(
            filter_,
            definition,
            0,
            allow_paths=allow_paths,
            rule_scope=rule_scope,
        )
        for filter_ in filters
    )
    maximum = _MAX_TASK_FILTERS if definition.key == "Task" else _MAX_FILTERS
    if sum(1 for _ in iter_filters(parsed)) > maximum:
        fail_value(f"filters cannot contain more than {maximum} conditions")
    return parsed


def iter_filters(nodes: Sequence[FilterNode]) -> Iterator[RecordFilter]:
    for node in nodes:
        if isinstance(node, FilterGroup):
            yield from iter_filters(node.filters)
        else:
            yield node


def _parse_node(
    raw: object,
    definition: ObjectDefinition,
    depth: int,
    *,
    allow_paths: bool = False,
    rule_scope: FieldRuleScope | None,
) -> FilterNode:
    owner = rule_scope.owner if rule_scope else None
    value = _coerce_mapping(raw)
    if "logic" not in value:
        if "left" in value and rule_scope is not None:
            leaf = _parse_filter(
                {key: item for key, item in value.items() if key != "left"},
                definition,
                owner=owner,
            )
            return _validation_left(leaf, value["left"], definition, rule_scope.subject)
        return _parse_filter(value, definition, allow_paths=allow_paths, owner=owner)
    levels = _MAX_GROUP_DEPTH + int(definition.key == "Task")
    if depth >= levels:
        fail_value(f"filter groups cannot be nested more than {levels} levels")
    if value.keys() != _GROUP_KEYS:
        fail_value("filter group allows only fields 'logic' and 'filters'")
    logic = value.get("logic")
    children = value.get("filters")
    if logic not in {"and", "or"}:
        fail_value("filter group logic must be 'and' or 'or'")
    if not is_object_array(children) or not children:
        fail_value("filter group requires a non-empty filters array")
    return FilterGroup(
        logic=cast("Literal['and', 'or']", logic),
        filters=tuple(
            _parse_node(
                child,
                definition,
                depth + 1,
                allow_paths=allow_paths,
                rule_scope=rule_scope,
            )
            for child in children
        ),
    )


def _validation_left(
    leaf: RecordFilter, raw: object, definition: ObjectDefinition, subject: str | None
) -> RecordFilter:
    if not is_string_object(raw):
        fail_value("The left operand must be a record expression")
    operand = expression_operand(raw, preserve_expression=True)
    if operand.expression is None:
        raise AssertionError
    field = readable_field(definition, leaf.field)
    if subject is not None and (
        leaf.field != subject or set(operand.paths) != {subject}
    ):
        fail_value("The left expression must read the field being validated")
    if subject is not None and field.type in {"relation", "relation_many"}:
        node = filter_expression.parsed(
            operand.expression, strict_arithmetic=operand.strict_arithmetic
        )
        if node.kind != "reference":
            fail_value("This condition must compare the selected relation itself")
        # A reference to this link is the ordinary authorized relation predicate.
        return leaf
    if any("." in path for path in operand.paths):
        fail_value("The left expression may read fields of this record only")
    # The left side is always scalar, including for membership or null tests.
    _validate_expression(
        definition,
        operand.expression,
        field,
        "eq",
        strict_arithmetic=operand.strict_arithmetic,
    )
    return replace(leaf, left=operand)


def _parse_filter(  # noqa: PLR0911 - typed operator dispatch
    filter_value: dict[str, object],
    definition: ObjectDefinition,
    *,
    allow_paths: bool = False,
    owner: ObjectDefinition | None = None,
) -> RecordFilter:
    field = _field(filter_value)
    if metric_filter := _task_metric_filter(filter_value, definition, field):
        return metric_filter
    field_definition = readable_field(definition, field)
    _validate_filterable(field, field_definition, allow_paths=allow_paths)
    operator = _operator(filter_value)
    operand = dynamic_operand(filter_value.get("value"), allow_owner=owner is not None)
    if field_definition.storage == "envelope" and field in AUTHOR_KEYS:
        filter_value = _author_filter(filter_value, field, operator)
    if operand is not None:
        return _parse_dynamic_filter(
            filter_value,
            owner if owner is not None and operand.owner else definition,
            field_definition,
            operator,
            operand,
        )
    if field_definition.type in {"relation", "relation_many"}:
        return _parse_relation_filter(filter_value, field_definition, operator)
    if operator in {"has", "not_has"}:
        fail_value("Membership requires a relation field")
    if field_definition.value_type in ARRAY_TYPES and operator in {"in", "not_in"}:
        fail_value("Array fields support exact eq or is_null, not scalar in")
    if operator == "eq":
        return _parse_eq_filter(filter_value, field_definition)
    if operator == "ne" or operator in {"lt", "lte", "gt", "gte"}:
        return _parse_comparison_filter(filter_value, field_definition, operator)
    if operator in {"in", "not_in"}:
        return _parse_in_filter(filter_value, field_definition, operator)
    return _parse_text_or_null_filter(filter_value, field_definition, operator)


def _author_filter(
    raw: dict[str, object], field: str, operator: FilterOp
) -> dict[str, object]:
    if operator not in AUTHOR_FILTER_OPERATORS:
        fail_value(f"Field '{field}' requires a user identity comparison")
    if "value" not in raw or dynamic_operand(raw["value"]) is not None:
        return raw
    value = raw["value"]
    values = value if is_object_array(value) else [value]
    normalized: list[str] = []
    for item in values:
        if not isinstance(item, str):
            fail_value(f"Field '{field}' requires user UUID values")
        try:
            normalized.append(str(UUID(item)))
        except ValueError:
            fail_value(f"Field '{field}' requires user UUID values")
    return {**raw, "value": normalized if is_object_array(value) else normalized[0]}


def _task_metric_filter(
    filter_value: dict[str, object], definition: ObjectDefinition, field: str
) -> RecordFilter | None:
    if filter_value.get("op") in TASK_RESOURCE_OPERATORS:
        operator = _operator(filter_value)
        if (
            definition.key != "Task"
            or field not in TASK_RESOURCE_TARGETS
            or filter_value.keys() != _VALUE_FILTER_KEYS
        ):
            fail_value(
                "Task resource membership requires a resource field and reference"
            )
        _validate_filterable(field, definition.field(field))
        reference = _record_reference(filter_value["value"])
        if reference.object_key != TASK_RESOURCE_TARGETS[field]:
            fail_value("Task resource reference has the wrong object type")
        return RelationFilter(field, operator, reference)
    if filter_value.get("op") == "has_blocking":
        if (
            definition.key != "Task"
            or field != "predecessors"
            or filter_value.keys() != _NULL_FILTER_KEYS
        ):
            fail_value("Blocking dependencies require the task predecessors field")
        _validate_filterable(field, definition.field(field))
        return RelationFilter(field, "has_blocking")
    return None


def _validate_filterable(
    field: str, field_definition: FieldDefinition, *, allow_paths: bool = False
) -> None:
    if "." in field and not allow_paths:
        fail_value(f"filter field '{field}' cannot reference relations")
    if field in _SYSTEM_FIELDS:
        fail_value(f"filter field '{field}' is not allowed")
    if field_definition.virtual:
        fail_value("Filtering on virtual calculated fields is not supported")
    if field_definition.archived:
        fail_value("Archived fields cannot be used in a query")
    if not field_definition.query_filter:
        fail_value("Field does not support filtering")


def _parse_relation_filter(
    raw: dict[str, object], definition: FieldDefinition, operator: FilterOp
) -> RelationFilter:
    field = definition.key
    if operator in {"is_null", "is_not_null"}:
        _parse_null_filter(raw, field, operator)
        return RelationFilter(field, operator)
    scalar = definition.type == "relation"
    supported: set[str] = {"has", "not_has"} | (
        {"eq", "ne", "in", "not_in"} if scalar else set()
    )
    if operator not in supported or raw.keys() != _VALUE_FILTER_KEYS:
        fail_value("Unsupported relation comparison")
    value = raw.get("value")
    if operator in {"in", "not_in"}:
        if not is_object_array(value) or len(value) > _MAX_IN_VALUES:
            fail_value("Relation membership requires a bounded reference array")
        return RelationFilter(
            field, operator, references=tuple(_record_reference(item) for item in value)
        )
    return RelationFilter(field, operator, _record_reference(value))


def _record_reference(value: object) -> RecordReference:
    if not is_string_object(value) or value.keys() != {"objectKey", "recordId"}:
        fail_value("Relation comparison requires objectKey and recordId")
    object_key, record_id = value.get("objectKey"), value.get("recordId")
    if (
        not isinstance(object_key, str)
        or not object_key
        or not isinstance(record_id, str)
    ):
        fail_value("Invalid relation reference")
    try:
        return RecordReference(object_key, UUID(record_id))
    except ValueError:
        fail_value("Invalid relation recordId")


def _parse_eq_filter(raw_filter: dict[str, object], field: FieldDefinition) -> EqFilter:
    """Validate equality shape and decode its non-null scalar value."""
    if "value" not in raw_filter:
        fail_value("eq filter requires value")
    if raw_filter.keys() != _VALUE_FILTER_KEYS:
        fail_value("eq filter allows only fields 'field', 'op' and 'value'")
    value = _literal_value(field, raw_filter["value"])
    if value is None:
        fail_value("eq filter does not allow null value")
    return EqFilter(field=field.key, operator="eq", value=value)


def _parse_comparison_filter(
    raw_filter: dict[str, object], field: FieldDefinition, operator: FilterOp
) -> ComparisonFilter:
    if operator != "ne" and (
        not (semantics := condition_types.get(field.value_type))
        or not semantics.ordered
    ):
        fail_value(f"{operator} is not supported for field type '{field.type}'")
    if "value" not in raw_filter or raw_filter.keys() != _VALUE_FILTER_KEYS:
        fail_value(f"{operator} filter requires only field, op and value")
    value = _literal_value(field, raw_filter["value"])
    if value is None:
        fail_value(f"{operator} filter does not allow null value")
    return ComparisonFilter(field=field.key, operator=operator, value=value)


def normalize_search(search: object | None) -> str | None:
    if search is None:
        return None
    if not isinstance(search, str):
        fail_value("search must be a string")
    normalized = search.strip()
    if len(normalized) > _MAX_SEARCH_LENGTH:
        fail_value("search must not exceed 200 characters")
    return normalized or None


def _parse_contains_filter(
    raw_filter: dict[str, object], field: FieldDefinition, operator: FilterOp
) -> ContainsFilter:
    if not (semantics := condition_types.get(field.value_type)) or not semantics.text:
        fail_value("contains is supported only for text fields")
    if raw_filter.keys() != _VALUE_FILTER_KEYS:
        fail_value("contains filter allows only fields 'field', 'op' and 'value'")
    value = raw_filter.get("value")
    if not isinstance(value, str) or not value or len(value) > _MAX_CONTAINS_LENGTH:
        fail_value("contains value must be a non-empty bounded string")
    return ContainsFilter(field=field.key, operator=operator, value=value)


def _parse_in_filter(
    raw_filter: dict[str, object], field: FieldDefinition, operator: FilterOp
) -> InFilter:
    """Validate membership shape and decode its bounded sequence of values."""
    if "value" not in raw_filter:
        fail_value("in filter requires value")
    if raw_filter.keys() != _VALUE_FILTER_KEYS:
        fail_value("in filter allows only fields 'field', 'op' and 'value'")
    raw_values = raw_filter["value"]
    if not is_object_array(raw_values):
        fail_value("in filter value must be an array")
    if len(raw_values) > _MAX_IN_VALUES:
        fail_value("in filter cannot contain more than 100 values")
    values = tuple(_decode_in_value(field, value, field.key) for value in raw_values)
    return InFilter(field=field.key, operator=operator, values=values)


def _parse_null_filter(
    raw_filter: dict[str, object], field: str, operator: FilterOp
) -> IsNullFilter:
    """Validate a NULL condition without applying write-time required rules."""
    if "value" in raw_filter:
        fail_value(f"{operator} filter cannot contain value")
    if raw_filter.keys() != _NULL_FILTER_KEYS:
        fail_value(f"{operator} filter allows only fields 'field' and 'op'")
    return IsNullFilter(field=field, operator=operator)


def _decode_in_value(
    definition: FieldDefinition,
    value: object,
    field: str,
) -> ScalarValue:
    decoded = None if value is None else _literal_value(definition, value)
    if decoded is None:
        fail_value(f"In filter for '{field}' cannot contain null")
    return decoded


def _literal_value(field: FieldDefinition, value: object) -> ScalarValue:
    if field.value_type not in CONTACT_TYPES:
        return decode(field, value)
    # Conditions are read-side literals, not new record values. In particular,
    # an existing rule may match an invalid preserved legacy address or number.
    # Preserve case and spaces too: normalizing here could make a retained value
    # unreachable by exact equality after a normalization/uniqueness collision.
    ordinary = value_field(field)
    kind = "string_array" if field.value_type in ARRAY_TYPES else "long_text"
    return decode(
        replace(
            ordinary, type=kind, result_type=None, config={}, required=False, rules={}
        ),
        value,
    )


def _coerce_mapping(raw_filter: object) -> dict[str, object]:
    if not isinstance(raw_filter, Mapping):
        fail_value("filter must be a JSON object")
    return cast("dict[str, object]", raw_filter)


def _field(raw_filter: dict[str, object]) -> str:
    field = raw_filter.get("field")
    if not isinstance(field, str):
        fail_value("filter field must be a string")
    if not field:
        fail_value("filter field cannot be empty")
    return field


def _operator(raw_filter: dict[str, object]) -> FilterOp:
    operator = raw_filter.get("op")
    if not isinstance(operator, str) or operator not in PROGRAMS:
        fail_value("Unknown filter operator")
    return cast("FilterOp", operator)


_SYSTEM_FIELDS: Final = frozenset(
    {
        "id",
        "version",
        "created_at",
        "updated_at",
        "deleted_at",
        "deletedAt",
    },
)


def _validate_expression(
    definition: ObjectDefinition,
    source_expression: str,
    field_definition: FieldDefinition,
    operator: FilterOp,
    *,
    strict_arithmetic: bool = False,
) -> None:
    if field_definition.type in {"relation", "relation_many"} or operator in {
        "has",
        "not_has",
    }:
        fail_value("Relation comparisons require a typed record reference")
    if (
        strict_arithmetic
        and field_definition.value_type == "short_text"
        and operator
        not in {
            "eq",
            "ne",
        }
    ):
        fail_value("Version 2 text filters only support equality and inequality")
    source_types: dict[str, str] = {}
    for path in filter_expression.paths(source_expression):
        if "." in path and not any(
            candidate.key == path for candidate in definition.fields
        ):
            continue
        source = readable_field(definition, path)
        if source.archived or source.virtual or not source.api_read:
            fail_value("Expression requires an active readable stored field")
        source_types[path] = source.value_type
    if len(source_types) == len(filter_expression.paths(source_expression)):
        filter_expression.validate(
            source_expression,
            source_types,
            field_definition.value_type,
            membership=operator in {"in", "not_in"},
            strict_arithmetic=strict_arithmetic,
        )


def _parse_dynamic_filter(  # noqa: C901 - shared typed operand dispatch
    filter_value: dict[str, object],
    definition: ObjectDefinition,
    field_definition: FieldDefinition,
    operator: FilterOp,
    operand: DynamicOperand,
) -> DynamicFilter:
    field = field_definition.key
    if filter_value.keys() != _VALUE_FILTER_KEYS or operator not in {
        "eq",
        "ne",
        "lt",
        "lte",
        "gt",
        "gte",
        "contains",
        "not_contains",
        "starts_with",
        "not_starts_with",
        "ends_with",
        "not_ends_with",
        "has",
        "not_has",
        "in",
        "not_in",
    }:
        fail_value("Dynamic value is unsupported for this operator")
    if operand.context == "current_year":
        if field_definition.value_type not in {"date", "datetime"} or operator not in {
            "eq",
            "ne",
        }:
            fail_value("Current year supports eq/ne for dates and datetimes")
    elif operand.expression is not None:
        _validate_expression(
            definition,
            operand.expression,
            field_definition,
            operator,
            strict_arithmetic=operand.strict_arithmetic,
        )
    elif field_definition.type in {"relation", "relation_many"}:
        if operator not in (
            {"eq", "ne", "in", "not_in", "has", "not_has"}
            if field_definition.type == "relation"
            else {"has", "not_has"}
        ):
            fail_value("Unsupported dynamic relation comparison")
        if not operand.path and operand.context not in {
            "current_user",
            "current_record",
        }:
            fail_value("Relation dynamic value requires a record reference")
        if operand.context and operator in {"in", "not_in"}:
            fail_value("A single context reference cannot be a collection")
    elif operand.context:
        if operator in {
            "in",
            "not_in",
            "contains",
            "not_contains",
            "starts_with",
            "not_starts_with",
            "ends_with",
            "not_ends_with",
        }:
            fail_value("Context value requires a scalar comparison")
        source_type = (
            "short_text"
            if field_definition.storage == "envelope"
            and field_definition.key in AUTHOR_KEYS
            and operand.context == "current_user"
            else CONTEXT_TYPES[operand.context]
        )
        require_compatible(field_definition, source_type)
    elif operand.path and "." not in operand.path:
        source = readable_field(definition, operand.path)
        if source.archived or source.virtual or not source.api_read:
            fail_value("Dynamic source must be an active readable stored field")
        _compatible_source(field_definition, source, operator)
    _validate_dynamic_operator(field_definition, operator)
    return DynamicFilter(field=field, operator=operator, operand=operand)


def _parse_text_or_null_filter(
    raw: dict[str, object], field: FieldDefinition, operator: FilterOp
) -> ContainsFilter | IsNullFilter:
    if operator in {
        "contains",
        "not_contains",
        "starts_with",
        "not_starts_with",
        "ends_with",
        "not_ends_with",
    }:
        return _parse_contains_filter(raw, field, operator)
    return _parse_null_filter(raw, field.key, operator)


def _compatible_source(
    target: FieldDefinition, source: FieldDefinition, operator: FilterOp
) -> None:
    membership = operator in {"in", "not_in"}
    adapter = condition_types.get(source.value_type)
    if membership != bool(adapter and adapter.element_type):
        fail_value("Collection operands require in or not_in")
    if not condition_types.compatible(
        target.value_type, source.value_type, collection=membership
    ):
        fail_value("Incompatible dynamic condition value")


def _validate_dynamic_operator(
    field_definition: FieldDefinition, operator: FilterOp
) -> None:
    semantics = condition_types.get(field_definition.value_type)
    if operator in {"lt", "lte", "gt", "gte"} and not (semantics and semantics.ordered):
        fail_value("This field does not support ordered comparison")
    if operator in {
        "contains",
        "not_contains",
        "starts_with",
        "not_starts_with",
        "ends_with",
        "not_ends_with",
    } and not (semantics and semantics.text):
        fail_value("Text predicates require a text field")


def query_fields(conditions: Sequence[RecordFilter]) -> list[str]:
    names = [item.field for item in conditions]
    for item in conditions:
        if item.left is not None:
            names.extend(item.left.paths)
    if any(item.operator == "has_blocking" for item in conditions):
        names.extend(("completed", "successors"))
    return names
