"""Compile the common Tag relation into ordinary record definitions."""

import json
from collections.abc import Mapping, Sequence
from dataclasses import replace
from typing import cast

from mp_crm.options.sources import catalogs_from_definitions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_definition
from mp_crm.records.field_settings import require_protected_field
from mp_crm.records.models import ObjectDefinition
from mp_crm.relations.models import RelationSpec

TAG_OBJECT = "Tag"
_NON_TAGGABLE = frozenset({TAG_OBJECT, "TaskList", "TaskListFolder"})
_FIELD_SOURCE = {
    "type": "relation_many",
    "presentation": {
        "create": False,
        "detail": False,
        "compact": False,
        "list": False,
        "layoutEditor": False,
        "copyable": False,
    },
}


def _membership(definition: ObjectDefinition) -> RelationSpec | None:
    relations = tuple(item for item in definition.relations if item.shared_tags)
    if len(relations) > 1:
        fail_definition("An object can only have one shared tag membership")
    return relations[0] if relations else None


def with_tag_memberships(
    definitions: Sequence[ObjectDefinition],
    installed: Mapping[str, ObjectDefinition] | None = None,
) -> tuple[ObjectDefinition, ...]:
    if not any(item.key == TAG_OBJECT and not item.archived for item in definitions):
        if any(_membership(item) for item in definitions):
            fail_definition("Shared tags require the Tag catalogue")
        return tuple(definitions)
    return tuple(
        _include(item, installed.get(item.key) if installed else None)
        for item in definitions
    )


def _include(
    definition: ObjectDefinition, installed: ObjectDefinition | None
) -> ObjectDefinition:
    declared = _membership(definition)
    previous = _membership(installed) if installed else None
    if definition.persistence != "physical" or definition.key in _NON_TAGGABLE:
        if declared is not None:
            fail_definition("Only ordinary records can have shared tags")
        return definition
    source = cast("dict[str, object]", json.loads(definition.snapshot))
    fields = cast("dict[str, object]", source["fields"])
    relations = cast("dict[str, object]", source.setdefault("relations", {}))
    if declared is not None:
        require_protected_field(
            definition.key,
            declared.source_field,
            _FIELD_SOURCE,
            fields.get(declared.source_field),
        )
        if previous is not None and previous.key != declared.key:
            fail_definition("The managed tag membership cannot be changed")
        return definition
    used = fields.keys() | relations.keys()
    key = previous.key if previous is not None else _available_key(used)
    if key in used:
        fail_definition("The managed tag membership cannot be replaced")
    fields[key] = _FIELD_SOURCE
    relations[key] = {
        "kind": "many_to_many",
        "sourceField": key,
        "target": TAG_OBJECT,
    }
    result = parse_definition(
        source, option_catalogs=catalogs_from_definitions((definition,))
    )
    identities = {field.key: field.id for field in definition.fields}
    return replace(
        result,
        id=definition.id,
        fields=tuple(
            replace(field, id=identities.get(field.key, field.id))
            for field in result.fields
        ),
    )


def _available_key(used: set[str]) -> str:
    if "tags" not in used:
        return "tags"
    key = "crmTags"
    suffix = 1
    while key in used:
        suffix += 1
        key = f"crmTags{suffix}"
    return key


def workflow_tag_contract(definition: ObjectDefinition) -> ObjectDefinition:
    """Ignore generated optional tag metadata when comparing legacy drift."""
    relation = _membership(definition)
    source = cast("dict[str, object]", json.loads(definition.snapshot))
    fields = cast("dict[str, object]", source["fields"])
    relations = cast("dict[str, object]", source.get("relations", {}))
    if relation is not None:
        fields.pop(relation.source_field)
        relations.pop(relation.key)
    if not relations:
        source.pop("relations", None)
    return replace(definition, snapshot=json.dumps(source))
