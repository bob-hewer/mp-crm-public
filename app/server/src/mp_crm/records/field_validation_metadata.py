"""Bind validation sources against candidate relation and calculation metadata."""

from collections.abc import Sequence
from dataclasses import replace

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.dynamic_value_scope import condition_scopes
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import PolicyState
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.records.errors import (
    FieldValidationDefinitionError,
    RecordError,
    fail_definition,
)
from mp_crm.records.field_catalogue import readable_field
from mp_crm.records.field_rules import (
    RULE_SOURCE_TYPES,
    rule_filters,
    validation_settings,
)
from mp_crm.records.filters import DynamicFilter, FilterNode, RecordFilter, iter_filters
from mp_crm.records.models import FieldDefinition, ObjectDefinition
from mp_crm.relations.graph import RelationGraph


def _stored_operand(field: FieldDefinition) -> None:
    if (
        field.storage != "column"
        or field.value_type not in RULE_SOURCE_TYPES
        or field.archived
    ):
        fail_definition("Linked record conditions require active stored scalar fields")


def linked_rule_target(
    decision: RecordDecision,
    field: str,
    target_key: str,
) -> RecordDecision:
    scope = relation_filter_scope(decision, field)
    targets = (scope.relation.source,) if scope.reverse else scope.relation.targets
    target = next(
        (
            target
            for target in targets
            if target.key == target_key and not target.archived
        ),
        None,
    )
    if target is None:
        fail_definition("The selected object is not an active target of this relation")
    if target.id not in {identifier for identifier, _ in scope.targets}:
        raise AccessDeniedError
    return replace(decision, definition=target)


def _validate_left_sources(decision: RecordDecision, condition: RecordFilter) -> None:
    for path in condition.left.paths if condition.left is not None else ():
        if not decision.query_field_readable(path):
            raise AccessDeniedError
        _stored_operand(readable_field(decision.definition, path))


def linked_rule_filters(
    decision: RecordDecision, raw: object, owner: RecordDecision
) -> tuple[FilterNode, ...]:
    filters = rule_filters(raw, decision.definition, owner=owner.definition)
    decision.require("read")
    for condition in iter_filters(filters):
        _stored_operand(readable_field(decision.definition, condition.field))
        _validate_left_sources(decision, condition)
        if isinstance(condition, DynamicFilter) and condition.operand.owner:
            path = condition.operand.path
            if (
                not path
                or not owner.query_field_readable(path)
                or not decision.query_field_readable(condition.field)
            ):
                raise AccessDeniedError
            source = owner.definition.field(path)
            _stored_operand(source)
            if source.computed:
                fail_definition(
                    "The proposed record cannot provide a calculated owner operand"
                )
            continue
        decision.validate_query((condition,), None)
        if not isinstance(condition, DynamicFilter):
            continue
        if condition.operand.context:
            fail_definition("Linked record conditions require record-local values")
        for scope in condition_scopes(decision, condition):
            _stored_operand(readable_field(scope.definition, scope.field))
            if (
                scope.relation_scope
                and decision.definition.field(scope.relation_scope.field).type
                != "relation"
            ):
                fail_definition("Linked record conditions require a to-one path")
    return filters


def validate_validation_paths(
    definitions: Sequence[ObjectDefinition], graph: RelationGraph
) -> None:
    for definition in definitions:
        if definition.archived:
            continue
        for field in definition.fields:
            if field.archived or "validation" not in field.rules:
                continue
            spec = validation_settings(field.rules["validation"])
            # Runtime reads require a fresh authorized decision for the actual writer.
            decision = RecordDecision(
                definition, PolicyState(0, ()), administrator=True, graph=graph
            )
            try:
                if spec.related_object:
                    target = linked_rule_target(
                        decision, field.key, spec.related_object
                    )
                    linked_rule_filters(target, spec.invalid_when, decision)
                    if spec.on_enter is not None:
                        decision.validate_query(
                            rule_filters(spec.on_enter, definition, allow_left=True),
                            None,
                        )
                else:
                    decision.validate_query(
                        rule_filters(spec.invalid_when, definition, subject=field.key),
                        None,
                    )
            except AccessDeniedError as error:
                raise FieldValidationDefinitionError(
                    field.key, "A source field is unavailable to record predicates"
                ) from error
            except RecordError as error:
                raise FieldValidationDefinitionError(field.key, str(error)) from error
