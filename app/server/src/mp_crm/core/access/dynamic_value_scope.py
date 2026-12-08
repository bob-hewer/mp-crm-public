"""Authorize every dynamic source before SQL reads a related field."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.related_predicate import related_predicate_scope
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.records import filter_expression
from mp_crm.records.condition_types import condition_types
from mp_crm.records.dynamic_values import DynamicOperand, require_compatible
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import AUTHOR_KEYS, readable_field
from mp_crm.records.selection import DynamicValueScope

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.records.filters import DynamicFilter
    from mp_crm.records.models import FieldDefinition
    from mp_crm.records.selection import RelationFilterScope


def dynamic_value_scope(
    decision: RecordDecision, item: DynamicFilter, *, expression_input: bool = False
) -> DynamicValueScope:
    path = item.operand.path
    if path is None:
        fail_value("Dynamic field path required")
    parts = path.split(".")
    definition = decision.definition
    scope = None
    many = False
    field = parts[-1]
    if len(parts) > 1:
        scope = relation_filter_scope(decision, parts[0])
        many = (
            scope.relation.spec.target_many
            if scope.reverse
            else scope.relation.spec.source_many
        )
        if many and item.operator not in {"in", "not_in"}:
            fail_value("Collection operands require in or not_in")
        targets = (scope.relation.source,) if scope.reverse else scope.relation.targets
        matching = tuple(
            target
            for target in targets
            if not item.operand.object_key or target.key == item.operand.object_key
        )
        if len(matching) != 1:
            fail_value("Polymorphic operands require an explicit target object")
        definition = matching[0]
        if definition.id not in {target for target, _ in scope.targets}:
            raise AccessDeniedError
    source_decision = replace(decision, definition=definition)
    if not source_decision.query_field_readable(field):
        raise AccessDeniedError
    if expression_input:
        source = readable_field(definition, field)
        if many or source.virtual or source.type in {"relation", "relation_many"}:
            fail_value("Expression references require scalar fields on to-one paths")
        return DynamicValueScope(path, definition, field, scope, None)
    reference_scope, source_many = _source_scope(decision, source_decision, item, field)
    many = many or source_many
    membership = item.operator in {"in", "not_in"}
    if many != membership:
        fail_value(
            "Collection sources require in/not_in; "
            "scalar sources require scalar comparison"
        )
    return DynamicValueScope(path, definition, field, scope, reference_scope)


def _left_field(decision: RecordDecision, field: str) -> FieldDefinition:
    if "." in field:
        scope = related_predicate_scope(decision, field)
        return readable_field(scope.definition, scope.field)
    return readable_field(decision.definition, field)


def _source_scope(
    decision: RecordDecision,
    source_decision: RecordDecision,
    item: DynamicFilter,
    field: str,
) -> tuple[RelationFilterScope | None, bool]:
    source_type = readable_field(source_decision.definition, field).value_type
    reference_scope = None
    many = False
    left = _left_field(decision, item.field)
    if source_type in {"relation", "relation_many"}:
        reference_scope = relation_filter_scope(source_decision, field)
        source_many = (
            reference_scope.relation.spec.target_many
            if reference_scope.reverse
            else reference_scope.relation.spec.source_many
        )
        many = source_many
        if left.type not in {"relation", "relation_many"}:
            fail_value("Record references are compatible only with relation fields")
        left_scope = relation_filter_scope(decision, item.field)
        allowed = {value for value, _ in left_scope.targets}
        if not all(value in allowed for value, _ in reference_scope.targets):
            fail_value("Related record types are incompatible")
    else:
        adapter = condition_types.get(source_type)
        if adapter and adapter.element_type:
            many = True
            source_type = adapter.element_type
        require_compatible(left, source_type)
    return reference_scope, many


def condition_scopes(
    decision: RecordDecision, item: DynamicFilter
) -> tuple[DynamicValueScope, ...]:
    if item.operand.expression is None:
        return (dynamic_value_scope(decision, item),) if item.operand.path else ()
    sources = tuple(
        dynamic_value_scope(
            decision,
            replace(item, operand=DynamicOperand(path=path)),
            expression_input=True,
        )
        for path in filter_expression.paths(item.operand.expression)
    )
    filter_expression.validate(
        item.operand.expression,
        {
            scope.path: readable_field(scope.definition, scope.field).value_type
            for scope in sources
        },
        _left_field(decision, item.field).value_type,
        membership=item.operator in {"in", "not_in"},
        strict_arithmetic=item.operand.strict_arithmetic,
    )
    return sources


def validate_dynamic_source(decision: RecordDecision, item: DynamicFilter) -> None:
    if item.operand.expression is not None or item.operand.path:
        condition_scopes(decision, item)
    elif item.operand.context in {"current_user", "current_record"}:
        if (
            item.operand.context == "current_user"
            and item.field in AUTHOR_KEYS
            and readable_field(decision.definition, item.field).storage == "envelope"
        ):
            return
        scope = relation_filter_scope(decision, item.field)
        key = (
            "User"
            if item.operand.context == "current_user"
            else decision.definition.key
        )
        targets = (scope.relation.source,) if scope.reverse else scope.relation.targets
        allowed = {value for value, _ in scope.targets}
        if not any(target.key == key and target.id in allowed for target in targets):
            raise AccessDeniedError
