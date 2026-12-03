"""Server-created stored-field projection bound to applied metadata identities."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.records.errors import fail_value

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition


@dataclass(frozen=True, slots=True)
class RecordProjection:
    object_id: UUID
    field_ids: frozenset[UUID]

    def stored_keys(self, definition: ObjectDefinition) -> tuple[str, ...]:
        domain = {field.id for field in definition.fields}
        if self.object_id != definition.id or not self.field_ids <= domain:
            fail_value("Record projection does not match the applied field domain")
        return tuple(
            field.key
            for field in definition.fields
            if field.id in self.field_ids
            and not field.archived
            and field.type not in {"relation", "relation_many"}
        )
