"""Pure create preparation shared by record writes and workflow rehearsal."""

from dataclasses import dataclass

from mp_crm.fields.catalogue import ARRAY_TYPES
from mp_crm.records.codec import decode
from mp_crm.records.errors import (
    FieldFailure,
    RequiredFieldError,
    ValueValidationError,
    field_failure,
    require_valid_fields,
)
from mp_crm.records.models import ObjectDefinition, ScalarValue


@dataclass(frozen=True)
class PreparedCreateValues:
    values: dict[str, ScalarValue]
    errors: tuple[FieldFailure, ...]

    def require(self) -> dict[str, ScalarValue]:
        require_valid_fields(self.errors)
        return self.values


def prepare_create_values(
    definition: ObjectDefinition,
    values: dict[str, object],
    required_fields: frozenset[str] | None = None,
    *,
    unresolved: frozenset[str] = frozenset(),
) -> PreparedCreateValues:
    """Unresolved symbolic inputs satisfy presence, never literal constraints."""
    normalized: dict[str, ScalarValue] = {}
    errors: list[FieldFailure] = []
    for field in definition.fields:
        if field.archived or field.type in {"relation", "relation_many"}:
            continue
        try:
            if field.computed or field.generated or field.key in unresolved:
                normalized[field.key] = None
            elif field.key in values:
                normalized[field.key] = decode(field, values[field.key])
            elif field.has_default:
                normalized[field.key] = decode(field, field.default)
            elif (
                field.required
                and "required" not in field.rules
                and (required_fields is None or field.key in required_fields)
            ):
                errors.append(RequiredFieldError(field.key))
            else:
                normalized[field.key] = () if field.type in ARRAY_TYPES else None
        except ValueValidationError as error:
            errors.append(field_failure(field.key, error))
    return PreparedCreateValues(normalized, tuple(errors))
