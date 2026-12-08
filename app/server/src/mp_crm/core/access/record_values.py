"""Split one public record payload without coupling scalar and relation writers."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal
from uuid import UUID

from mp_crm.fields.value_presence import is_empty_value
from mp_crm.records.errors import RequiredFieldError, require_valid_fields
from mp_crm.records.field_catalogue import RECORD_ID_FIELD

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.records.models import ObjectDefinition, RecordResult


def creation_candidate(
    decision: RecordDecision,
    values: dict[str, object],
    actor: UUID,
    record_id: UUID | None = None,
) -> dict[str, object]:
    """Preview the same internal self-owner initialization as record creation."""
    owner = decision.definition.owner_field
    candidate = dict(values)
    if owner and values.get(owner) is None:
        candidate[owner] = str(actor)
    if record_id is not None:
        candidate[RECORD_ID_FIELD] = str(record_id)
    return candidate


@dataclass(frozen=True, slots=True)
class RecordValues:
    scalars: dict[str, object]
    relations: dict[str, object]


@dataclass(frozen=True, slots=True)
class RelationValueChange:
    actor_id: UUID
    decision: RecordDecision
    record: RecordResult
    values: dict[str, object]
    action: Literal["create", "update"]
    expected_version: int


def split_record_values(
    definition: ObjectDefinition,
    values: dict[str, object],
    *,
    creating: bool,
) -> RecordValues:
    """Partition an already-authorized payload and enforce relation presence rules."""
    relation_fields = {
        field.key: field
        for field in definition.fields
        if not field.archived and field.type in {"relation", "relation_many"}
    }
    scalars = {
        key: value for key, value in values.items() if key not in relation_fields
    }
    relations = {key: value for key, value in values.items() if key in relation_fields}
    errors = relation_value_errors(definition, values, creating=creating)
    require_valid_fields(errors)
    return RecordValues(scalars, relations)


def relation_value_errors(
    definition: ObjectDefinition, values: dict[str, object], *, creating: bool
) -> tuple[RequiredFieldError, ...]:
    """Current relation presence constraints, shared with publication rehearsal."""
    errors: list[RequiredFieldError] = []
    relation_fields = {
        field.key: field
        for field in definition.fields
        if not field.archived and field.type in {"relation", "relation_many"}
    }
    if creating:
        for key, field in relation_fields.items():
            if (
                field.always_required
                and key != definition.owner_field
                and key not in values
            ):
                errors.append(RequiredFieldError(key, relation=True))
    for key, field in relation_fields.items():
        if key in values and field.always_required and is_empty_value(values[key]):
            errors.append(RequiredFieldError(key, relation=True, empty=True))
    return tuple(errors)
