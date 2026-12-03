"""SQL descriptors owned by one applied registry snapshot or standalone compiler."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.records.storage import record_table

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy import Table

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.relations.models import RelationDefinition


class QueryTables:
    """Never shared with DDL, another transaction, or another metadata generation."""

    def __init__(self) -> None:
        self._records: dict[UUID, Table] = {}
        self._relations: dict[UUID, Table] = {}

    def record(self, definition: ObjectDefinition) -> Table:
        table = self._records.get(definition.id)
        if table is None:
            table = record_table(definition)
            self._records[definition.id] = table
        return table

    def relation(self, definition: RelationDefinition) -> Table:
        table = self._relations.get(definition.id)
        if table is None:
            table = relation_query_table(definition)
            self._relations[definition.id] = table
        return table
