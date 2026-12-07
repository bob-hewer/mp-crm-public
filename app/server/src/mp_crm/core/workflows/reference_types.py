"""Workflow reference types come from the canonical readable field catalogue."""

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.workflows.human_models import HumanField
from mp_crm.core.workflows.value_types import ValueType
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import AUTHOR_KEYS, readable_field


def field_type(decision: RecordDecision, key: str) -> ValueType:
    field = readable_field(decision.definition, key)
    if field.storage == "envelope" and key in AUTHOR_KEYS:
        return ValueType("record_id", ("User",))
    if field.type not in {"relation", "relation_many"}:
        config = (
            field.result_config
            if field.type in {"lookup", "rollup", "expression"}
            else field.config
        )
        precision = config.get("precision")
        return ValueType(
            field.value_type, precision=precision if type(precision) is int else None
        )
    if decision.graph is None:
        return fail_value("Relation metadata is unavailable")
    relation = decision.graph.endpoint(decision.definition.key, key)
    forward = (
        relation.source.key == decision.definition.key
        and relation.spec.source_field == key
    )
    targets = (
        tuple(item.key for item in relation.targets)
        if forward
        else (relation.source.key,)
    )
    return ValueType(
        "relation",
        targets,
        field.type == "relation_many",
        relation.spec.polymorphic and forward,
    )


def human_type(field: HumanField) -> ValueType:
    if field.kind == "collection":
        return ValueType(
            "json",
            many=True,
            columns=tuple((col.key, human_type(col)) for col in field.columns),
        )
    return (
        ValueType(
            "relation",
            field.allowed_objects,
            field.kind == "relation_many",
            len(field.allowed_objects) > 1,
        )
        if field.relation
        else ValueType(field.kind)
    )
