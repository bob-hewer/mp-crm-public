"""Project one logical field to its inferred ordinary codec/storage descriptor."""

from dataclasses import replace

from mp_crm.records.errors import fail_value
from mp_crm.records.models import FieldDefinition


def value_field(field: FieldDefinition) -> FieldDefinition:
    if field.type not in {"lookup", "rollup", "expression"}:
        return field
    if field.type == "expression" and field.result_type is None:
        return field
    if field.result_type is None:
        fail_value("Derived field requires a compiled metadata catalogue")
    return replace(
        field,
        type=field.value_type,
        config=field.result_config,
        calculation=None,
        storage="column",
    )
