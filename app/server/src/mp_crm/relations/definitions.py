"""Parse relation declarations and access mappings in the named-schema format."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Literal, cast

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import fail_definition
from mp_crm.relations.models import (
    POLYMORPHIC_RELATION_KINDS,
    RelationSpec,
    RelationTargetEndpoint,
)

MAX_RELATIONS = 100
MAX_POLYMORPHIC_TARGETS = 50

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition
    from mp_crm.relations.models import RelationKind

_KEY = re.compile(r"^[a-z][A-Za-z0-9]{0,62}$")
_ENTITY = re.compile(r"^[A-Z][A-Za-z0-9]{0,62}$")
_KINDS = POLYMORPHIC_RELATION_KINDS | {
    "one_to_one",
    "one_to_many",
    "many_to_one",
    "many_to_many",
}
_PROPERTIES = frozenset(
    {
        "kind",
        "metadataProtection",
        "sourceField",
        "target",
        "targetField",
        "targetKey",
        "targetEndpoints",
        "inverseGeneration",
        "allowedTargets",
        "taskContexts",
        "archived",
        "deleted",
    }
)


def _key(value: object, *, entity: bool = False) -> str:
    expression = _ENTITY if entity else _KEY
    if not isinstance(value, str) or not expression.fullmatch(value):
        fail_definition("Invalid relation entity or field key")
    return value


def _target_endpoints(raw: object) -> tuple[RelationTargetEndpoint, ...]:
    if not is_string_object(raw):
        fail_definition("targetEndpoints must be an object")
    result: list[RelationTargetEndpoint] = []
    for object_key, value in sorted(raw.items()):
        if not is_string_object(value) or set(value) != {"key", "field"}:
            fail_definition("Each targetEndpoints entry requires only key and field")
        result.append(
            RelationTargetEndpoint(
                _key(object_key, entity=True), _key(value["key"]), _key(value["field"])
            )
        )
    return tuple(result)


def _polymorphic_endpoints(
    raw: dict[str, object], targets: tuple[str, ...]
) -> tuple[RelationTargetEndpoint, ...]:
    if (
        raw.get("target") is not None
        or not targets
        or raw.get("targetField") is not None
        or "targetKey" in raw
    ):
        fail_definition(
            "Polymorphic relation needs allowedTargets, no target, targetField "
            "or targetKey"
        )
    endpoints = _target_endpoints(raw.get("targetEndpoints", {}))
    if any(item.object_key not in targets for item in endpoints):
        fail_definition("targetEndpoints objects must belong to allowedTargets")
    return endpoints


def _inverse_generation(
    raw: dict[str, object], *, polymorphic: bool
) -> Literal["auto", "none"]:
    if not polymorphic and "inverseGeneration" in raw:
        fail_definition("inverseGeneration is supported only by polymorphic relations")
    value = raw.get("inverseGeneration", "auto")
    if not isinstance(value, str) or value not in {"auto", "none"}:
        fail_definition("inverseGeneration must be auto or none")
    return cast("Literal['auto', 'none']", value)


def _parse(key: str, raw: object) -> RelationSpec:
    _key(key)
    if not is_string_object(raw) or set(raw) - _PROPERTIES:
        fail_definition("Invalid relation definition properties")
    kind = raw.get("kind")
    if not isinstance(kind, str) or kind not in _KINDS:
        fail_definition("Unknown relation kind")
    archived = raw.get("archived", False)
    if not isinstance(archived, bool):
        fail_definition("Relation archived must be boolean")
    deleted = raw.get("deleted", False)
    if not isinstance(deleted, bool) or (deleted and not archived):
        fail_definition("Deleted relations must be archived")
    source = _key(raw.get("sourceField"))
    target = raw.get("target")
    inverse = raw.get("targetField")
    target_key = raw.get("targetKey")
    generation = _inverse_generation(
        raw, polymorphic=kind in POLYMORPHIC_RELATION_KINDS
    )
    allowed = raw.get("allowedTargets", [])
    if not is_object_array(allowed) or len(allowed) > MAX_POLYMORPHIC_TARGETS:
        fail_definition("allowedTargets must contain at most 50 entity keys")
    targets = tuple(_key(item, entity=True) for item in allowed)
    if len(set(targets)) != len(targets):
        fail_definition("Duplicate polymorphic target")
    if kind in POLYMORPHIC_RELATION_KINDS:
        return RelationSpec(
            key,
            cast("RelationKind", kind),
            source,
            allowed_targets=targets,
            archived=archived,
            target_endpoints=_polymorphic_endpoints(raw, targets),
            inverse_generation=generation,
        )
    if "targetEndpoints" in raw:
        fail_definition(
            "Static relations use targetKey/targetField, not targetEndpoints"
        )
    if targets:
        fail_definition("Static relation cannot specify allowedTargets")
    return RelationSpec(
        key,
        cast("RelationKind", kind),
        source,
        _key(target, entity=True),
        None if inverse is None else _key(inverse),
        archived=archived,
        target_key=None if target_key is None else _key(target_key),
    )


def _parse_task_context(
    key: str, raw: dict[str, object], object_key: str
) -> RelationSpec:
    if (
        (object_key, key) != ("Task", "contexts")
        or {
            name: value
            for name, value in raw.items()
            if name
            not in {
                "targetEndpoints",
                "inverseGeneration",
                "metadataProtection",
            }
        }
        != {
            "kind": "polymorphic_to_many",
            "sourceField": "contexts",
            "taskContexts": True,
        }
        or raw["taskContexts"] is not True
        or not isinstance(raw.get("inverseGeneration", "auto"), str)
        or raw.get("inverseGeneration", "auto") not in {"auto", "none"}
    ):
        fail_definition(
            "Only the factory task context relation uses configured CRM types"
        )
    return RelationSpec(
        key,
        "polymorphic_to_many",
        "contexts",
        task_contexts=True,
        target_endpoints=_target_endpoints(raw.get("targetEndpoints", {})),
        inverse_generation=cast(
            "Literal['auto', 'none']", raw.get("inverseGeneration", "auto")
        ),
    )


def parse_relations(raw: object, object_key: str) -> tuple[RelationSpec, ...]:
    if not is_string_object(raw):
        fail_definition("relations must be an object")
    if len(raw) > MAX_RELATIONS:
        fail_definition("At most 100 declared relations per object")
    return tuple(
        _parse_task_context(key, value, object_key)
        if is_string_object(value) and "taskContexts" in value
        else _parse(key, value)
        for key, value in raw.items()
    )


def parse_access(
    raw: object, fields: tuple[FieldDefinition, ...]
) -> tuple[str | None, str | None]:
    if not is_string_object(raw) or set(raw) - {"ownerField", "groupField"}:
        fail_definition("access supports only ownerField and groupField")
    known = {field.key: field for field in fields}
    result: list[str | None] = []
    for name in ("ownerField", "groupField"):
        value = raw.get(name)
        if value is not None:
            value = _key(value)
            field = known.get(value)
            if field is None or field.type != "relation":
                fail_definition("Access mapping must reference a to-one relation field")
        result.append(value)
    if result[0] is not None and result[0] == result[1]:
        fail_definition("Owner and group fields must differ")
    return result[0], result[1]
