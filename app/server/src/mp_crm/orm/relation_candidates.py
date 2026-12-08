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
    if candidates.unique_conflicts:
        clauses.extend(_available_unique_targets(definition, candidates, tables))
    return and_(*clauses)


def _available_unique_targets(
    definition: ObjectDefinition, candidates: RelationCandidates, tables: QueryTables
) -> list[ColumnElement[bool]]:
    # Owner queries may themselves contain relation filters. Import their ordinary
    # compiler here because it also uses the candidate-free row selection path.
    from mp_crm.orm.record_filter_compiler import compile_record_filters  # noqa: PLC0415
    from mp_crm.orm.record_selection import selection_predicate  # noqa: PLC0415

    endpoint = candidates.endpoint
    edge = tables.relation(endpoint.relation).alias()
    owner_id = edge.c.target_id if endpoint.reverse else edge.c.source_id
    target_id = edge.c.source_id if endpoint.reverse else edge.c.target_id
    available: list[ColumnElement[bool]] = []
    for plan in candidates.unique_conflicts:
        owner = tables.record(plan.definition)
        occupied = (
            select(target_id)
            .select_from(
                identity_table.join(
                    owner, owner.c.record_id == identity_table.c.id
                ).join(edge, owner_id == identity_table.c.id)
            )
            .where(
                identity_table.c.object_id == plan.definition.id,
                identity_table.c.deleted_at.is_(None),
                selection_predicate(plan.definition, plan.selection, tables=tables),
                *compile_record_filters(
                    table=owner,
                    filters=plan.filters,
                    selection=plan.selection,
                    tables=tables,
                ),
            )
            .correlate(None)
        )
        if "target_object_id" in edge.c:
            occupied = occupied.where(
                edge.c.target_object_id
                == (plan.definition.id if endpoint.reverse else definition.id)
            )
        available.append(identity_table.c.id.not_in(occupied))
    return available
