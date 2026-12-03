"""Typed, server-bound query shared by records and presentation adapters."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

from mp_crm.fields.catalogue import ARRAY_TYPES, RELATION_TYPES
from mp_crm.records.errors import fail_value
from mp_crm.records.field_catalogue import readable_field

MAX_PAGE_SIZE = 100

if TYPE_CHECKING:
    from mp_crm.records.filters import FilterNode
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.selection import RecordSelection


@dataclass(frozen=True, slots=True)
class RecordQueryPlan:
    definition: ObjectDefinition
    selection: RecordSelection
    filters: tuple[FilterNode, ...] = ()
    search: str | None = None
    search_fields: tuple[str, ...] = ()
    sort_field: str | None = None
    sort_direction: Literal["asc", "desc"] = "asc"


def validate_page(limit: int, offset: int) -> None:
    if type(limit) is not int or not 1 <= limit <= MAX_PAGE_SIZE:
        fail_value("limit must be between 1 and 100")
    if type(offset) is not int or offset < 0:
        fail_value("offset must be non-negative")


def validate_sort(
    definition: ObjectDefinition, field_key: str | None, direction: str
) -> Literal["asc", "desc"]:
    if direction not in {"asc", "desc"}:
        fail_value("sort_direction must be 'asc' or 'desc'")
    if field_key is None:
        if direction != "asc":
            fail_value("sort_direction must be 'asc' when sort field is omitted")
    else:
        field = readable_field(definition, field_key)
        if (
            field.archived
            or field.virtual
            or field.value_type in ARRAY_TYPES | RELATION_TYPES
            or not field.query_sort
        ):
            fail_value("Sorting requires an active scalar non-array field")
    return "desc" if direction == "desc" else "asc"
