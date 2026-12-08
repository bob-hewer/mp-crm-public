"""Project endpoint cardinality and readable target types, without source JSON."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.relations.active_targets import active_targets

if TYPE_CHECKING:
    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.records.models import FieldDefinition
    from mp_crm.relations.models import RelationDefinition


def endpoint_metadata(
    decision: RecordDecision,
    relation: RelationDefinition,
    *,
    reverse: bool,
) -> dict[str, object]:
    targets = (relation.source,) if reverse else active_targets(relation)
    if (relation.spec.task_contexts or relation.spec.shared_tags) and not reverse:
        targets = tuple(
            target
            for target in targets
            if replace(decision, definition=target).allows("read")
        )
    readable = [target.key for target in targets]
    many = relation.spec.target_many if reverse else relation.spec.source_many
    return {
        "relatedObjects": readable,
        "cardinality": "many" if many else "one",
        **({"sharedTags": True} if relation.spec.shared_tags else {}),
    }


def relation_value_schema(
    decision: RecordDecision, field: FieldDefinition, *, update: bool = False
) -> dict[str, object]:
    """Write schemas expose the same relation values accepted by record commands."""
    if decision.graph is None:
        raise AccessDeniedError
    relation = decision.graph.endpoint(decision.definition.key, field.key)
    reference: dict[str, object] = {"type": "string", "format": "uuid"}
    forward = (
        relation.source.key == decision.definition.key
        and relation.spec.source_field == field.key
    )
    if relation.spec.polymorphic and forward:
        reference = {
            "type": "object",
            "properties": {
                "objectKey": {
                    "type": "string",
                    "enum": [
                        target.key
                        for target in relation.targets
                        if replace(decision, definition=target).allows("read")
                    ],
                },
                "recordId": {"type": "string", "format": "uuid"},
            },
            "required": ["objectKey", "recordId"],
            "additionalProperties": False,
        }
    if field.type == "relation_many":
        collection: dict[str, object] = {
            "type": "array",
            "items": reference,
            "minItems": 1 if field.always_required else 0,
            "description": (
                "Complete visible membership; duplicate references are normalized."
            ),
        }
        if not update:
            return collection
        return {
            "oneOf": [
                collection,
                {
                    "type": "object",
                    "properties": {
                        key: {"type": "array", "items": reference}
                        for key in ("add", "remove")
                    },
                    "required": ["add", "remove"],
                    "additionalProperties": False,
                    "description": (
                        "Apply explicit additions/removals to current membership; "
                        "unmentioned links are preserved. Duplicate references "
                        "are normalized. Add/remove must not overlap."
                    ),
                },
            ]
        }
    return (
        reference if field.always_required else {"anyOf": [reference, {"type": "null"}]}
    )
