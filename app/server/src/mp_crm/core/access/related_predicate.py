"""Authorize one-hop field predicates against the root and related row policies."""

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import readable_field, readable_fields
from mp_crm.records.selection import DynamicValueScope

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.records.models import FieldDefinition, ObjectDefinition


def related_predicate_scope(decision: "RecordDecision", path: str) -> DynamicValueScope:
    edge, leaf = path.split(".", 1)
    if not leaf or "." in leaf:
        fail_value("Related conditions support one relation hop")
    if edge not in {item.key for item in readable_fields(decision.definition)}:
        raise AccessDeniedError
    endpoint = relation_filter_scope(decision, edge)
    targets = (
        (endpoint.relation.source,) if endpoint.reverse else endpoint.relation.targets
    )
    if len(targets) != 1 or targets[0].id == decision.definition.id:
        fail_value("Choose one related object type distinct from the root")
    target = targets[0]
    owner = replace(decision, definition=target)
    if leaf not in {
        item.key for item in readable_fields(target)
    } or not owner.query_field_readable(leaf):
        raise AccessDeniedError
    field = readable_field(target, leaf)
    if (
        field.archived
        or not field.query_filter
        or field.type in {"relation", "relation_many"}
    ):
        fail_value("The related field must support scalar filtering")
    return DynamicValueScope(path, target, leaf, endpoint)


def group_cardinality(scope: DynamicValueScope) -> bool:
    endpoint = scope.relation_scope
    if endpoint is None:
        fail_value("Related conditions require an authorized endpoint")
    return (
        endpoint.relation.spec.target_many
        if endpoint.reverse
        else endpoint.relation.spec.source_many
    )


# Preflight bounds recursion before the canonical, object-specific group validation.
MAX_PREFLIGHT_DEPTH = 5


def prepare_predicates(
    decision: "RecordDecision", filters: object, known: set[str]
) -> tuple[object, "ObjectDefinition"]:
    aliases: dict[str, FieldDefinition] = {}

    def visit(nodes: object, depth: int) -> object:
        if not is_object_array(nodes):
            return nodes
        if depth > MAX_PREFLIGHT_DEPTH:
            fail_value("Condition group nesting limit exceeded")
        result: list[object] = []
        for raw in nodes:
            if not is_string_object(raw):
                result.append(raw)
                continue
            field = raw.get("field")
            if isinstance(field, str) and "." in field:
                scope = related_predicate_scope(decision, field)
                aliases[field] = replace(
                    readable_field(scope.definition, scope.field), key=field
                )
                result.append(_related_node(raw, scope))
            elif isinstance(field, str) and (
                field not in known or not decision.query_field_readable(field)
            ):
                raise AccessDeniedError
            elif "filters" in raw:
                result.append({**raw, "filters": visit(raw["filters"], depth + 1)})
            else:
                result.append(raw)
        return result

    normalized = visit(filters, 0)
    definition = decision.definition
    if aliases:
        definition = replace(definition, fields=(*definition.fields, *aliases.values()))
    return normalized, definition


def _related_node(
    raw: dict[str, object], scope: DynamicValueScope
) -> dict[str, object]:
    if "relatedGroup" in raw:
        if raw["relatedGroup"] is not True or raw.get("op") not in {"eq", "is_null"}:
            fail_value("Invalid related aggregate group")
        return {key: value for key, value in raw.items() if key != "relatedGroup"}
    if group_cardinality(scope):
        fail_value("Scalar conditions require a to-one path")
    return raw
