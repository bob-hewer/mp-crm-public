"""Existing immutable record-table naming contract, independent of SQLAlchemy."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from mp_crm.records.models import ObjectDefinition


def physical_table_name(definition: ObjectDefinition) -> str:
    return f"record_{definition.key}"
