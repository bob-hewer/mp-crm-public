"""Reject authored type changes before type-specific candidate validation."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import ObjectDefinition


@dataclass(frozen=True, slots=True)
class FieldTypeEdit:
    object_key: str
    field_key: str
    original_type: str
    document_index: int


def field_type_edits(
    documents: Sequence[object], installed: Sequence[ObjectDefinition]
) -> tuple[FieldTypeEdit, ...]:
    types = {
        item.key: {field.key: field.type for field in item.fields} for item in installed
    }
    edits: list[FieldTypeEdit] = []
    seen: set[str] = set()
    for index, document in enumerate(documents):
        if not is_string_object(document):
            continue
        key, fields = document.get("key"), document.get("fields")
        if not isinstance(key, str):
            continue
        if key in seen:
            fail_definition("Metadata source contains duplicate object keys")
        seen.add(key)
        if not is_string_object(fields):
            continue
        for field_key, original_type in types.get(key, {}).items():
            field = fields.get(field_key)
            if is_string_object(field) and field.get("type") != original_type:
                edits.append(FieldTypeEdit(key, field_key, original_type, index))
    return tuple(edits)


def reject_field_type_edits(edits: Sequence[FieldTypeEdit]) -> None:
    if edits:
        names = ", ".join(
            sorted({f"{edit.object_key}.{edit.field_key}" for edit in edits})
        )
        fail_definition(
            f"Existing field types cannot be edited ({names}); "
            "a standard upgrade requires an explicit version-owned migration"
        )


def restored_type_documents(
    documents: Sequence[object], edits: Sequence[FieldTypeEdit]
) -> list[object]:
    """Restore only installed type tokens, keeping the caller's candidate intact."""
    restored = deepcopy(list(documents))
    for edit in edits:
        document = restored[edit.document_index]
        fields = document.get("fields") if is_string_object(document) else None
        field = fields.get(edit.field_key) if is_string_object(fields) else None
        if not is_string_object(field):
            fail_definition("Cannot restore the authored field type")
        field["type"] = edit.original_type
    return restored
