"""Mandatory relation picker restrictions, composed with ACL before pagination."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import and_, select

from mp_crm.orm.query_tables import QueryTables
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from sqlalchemy.sql.elements import ColumnElement

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.selection import RelationCandidates


def candidate_predicate(
    definition: ObjectDefinition,
    candidates: RelationCandidates,
    *,
    tables: QueryTables | None = None,
) -> ColumnElement[bool]:
    tables = tables or QueryTables()
    clauses: list[ColumnElement[bool]] = []
    endpoint = candidates.endpoint
    relation = endpoint.relation
    table = tables.relation(relation)
    excluded = tuple(
        item.record_id
        for item in candidates.excluded
        if item.object_key == definition.key
    )
    if excluded:
        clauses.append(identity_table.c.id.not_in(excluded))
    # Filter before LIMIT/count. A single opposite endpoint must be vacant,
    # including links to archived or ACL-hidden anchors.
    if endpoint.reverse:
        conditions = [table.c.source_id == identity_table.c.id]
        if relation.spec.source_many:
            conditions.append(table.c.target_id == endpoint.anchor.record_id)
            if "target_object_id" in table.c:
                conditions.append(table.c.target_object_id == endpoint.definition.id)
    else:
        conditions = [table.c.target_id == identity_table.c.id]
        if "target_object_id" in table.c:
            conditions.append(table.c.target_object_id == definition.id)
        if relation.spec.target_many:
            conditions.append(table.c.source_id == endpoint.anchor.record_id)
    clauses.append(
        ~select(table.c.source_id).where(*conditions).correlate(identity_table).exists()
    )
    return and_(*clauses)
