"""Typed whole-value replacements used by composite record mutations."""

from dataclasses import dataclass
from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import ValueValidationError, fail_value, field_failure
from mp_crm.records.selection import RowVisibility
from mp_crm.relations.models import RecordReference, RelationEndpoint


@dataclass(frozen=True, slots=True)
class RelationReplacement:
    endpoint: RelationEndpoint
    targets: tuple[RecordReference, ...]
    removed: tuple[RecordReference, ...] | None = None
    target_visibility: RowVisibility | None = None


INLINE_RELATION_LIMIT = 50


def replacement_from_value(
    endpoint: RelationEndpoint, value: object, *, allow_delta: bool = False
) -> RelationReplacement:
    """Decode a complete value or an explicit many-side update delta."""
    try:
        return _replacement(endpoint, value, allow_delta=allow_delta)
    except ValueValidationError as error:
        if endpoint.field is None:
            raise
        raise field_failure(endpoint.field, error) from error


def _replacement(
    endpoint: RelationEndpoint, value: object, *, allow_delta: bool
) -> RelationReplacement:
    if endpoint.many and is_string_object(value):
        if not allow_delta or set(value) != {"add", "remove"}:
            fail_value("A relation delta requires add and remove arrays on update")
        added = _references(endpoint, value["add"])
        removed = _references(endpoint, value["remove"])
        if set(added) & set(removed):
            fail_value("A relation delta cannot add and remove the same record")
        return RelationReplacement(endpoint, added, removed)
    if endpoint.many:
        targets = _references(endpoint, value)
    else:
        targets = () if value is None else (_reference(endpoint, value),)
    if len(set(targets)) != len(targets):
        targets = tuple(dict.fromkeys(targets))
    return RelationReplacement(endpoint, targets)


def _references(
    endpoint: RelationEndpoint, value: object
) -> tuple[RecordReference, ...]:
    if not is_object_array(value):
        fail_value("A to-many relation value must be an array")
    return tuple(dict.fromkeys(_reference(endpoint, item) for item in value))


def _reference(endpoint: RelationEndpoint, value: object) -> RecordReference:
    relation = endpoint.relation
    if endpoint.polymorphic:
        if not is_string_object(value) or set(value) != {"objectKey", "recordId"}:
            fail_value("A polymorphic relation value requires objectKey and recordId")
        object_key, raw_id = value["objectKey"], value["recordId"]
        if not isinstance(object_key, str):
            fail_value("Relation objectKey must be text")
    else:
        object_key = (
            relation.source.key if endpoint.reverse else relation.targets[0].key
        )
        raw_id = value
    if not isinstance(raw_id, str):
        fail_value("Relation record IDs must be UUID strings")
    try:
        record_id = UUID(raw_id)
    except ValueError:
        fail_value("Relation record IDs must be valid UUIDs")
    reference = RecordReference(object_key, record_id)
    # Reuse the persistence-neutral type/cardinality validation.
    if endpoint.reverse:
        if reference.object_key != relation.source.key:
            fail_value("Reverse relation target must match its source type")
    else:
        relation.target(reference.object_key)
    return reference
