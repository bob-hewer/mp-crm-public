"""One bounded window query for every anchor of a homogeneous relation group."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import func, select

from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.record_selection import selection_predicate
from mp_crm.records.storage import identity_table

if TYPE_CHECKING:
    from sqlalchemy import Table
    from sqlalchemy.sql.selectable import Subquery

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.projection import RecordProjection
    from mp_crm.records.selection import RecordSelection, RelatedToBatch


def ranked_relation_rows(  # noqa: PLR0913 - projection and explicit SQL descriptor owner
    definition: ObjectDefinition,
    related: RelatedToBatch,
    selection: RecordSelection | None,
    projection: RecordProjection | None = None,
    *,
    target: Table,
    tables: QueryTables | None = None,
) -> Subquery:
    tables = tables or QueryTables()
    edge = tables.relation(related.relation)
    anchor_id = edge.c.target_id if related.reverse else edge.c.source_id
    target_id = edge.c.source_id if related.reverse else edge.c.target_id
    conditions = [
        anchor_id.in_(tuple(anchor.record_id for anchor in related.anchors)),
        identity_table.c.object_id == definition.id,
        identity_table.c.deleted_at.is_(None),
        selection_predicate(definition, selection, tables=tables),
    ]
    if "target_object_id" in edge.c:
        conditions.append(
            edge.c.target_object_id
            == (
                related.relation.target(related.anchors[0].object_key).id
                if related.reverse
                else definition.id
            )
        )
    # Rank narrow identities before projecting fields. A full collection still
    # participates in COUNT/ACL, but wide field values need not be sorted for
    # records outside the bounded preview prefix.
    ranked = (
        select(
            identity_table.c.id.label("preview_target_id"),
            anchor_id.label("preview_anchor_id"),
            func.row_number()
            .over(
                partition_by=anchor_id,
                order_by=(identity_table.c.created_at, identity_table.c.id),
            )
            .label("preview_row_number"),
            func.count().over(partition_by=anchor_id).label("preview_total"),
        )
        .select_from(
            edge.join(identity_table, identity_table.c.id == target_id).join(
                target, target.c.record_id == identity_table.c.id
            )
        )
        .where(*conditions)
        .subquery()
    )
    return (
        select(
            identity_table,
            *(target.c[key] for key in projection.stored_keys(definition))
            if projection is not None
            else target.c,
            ranked.c.preview_anchor_id,
            ranked.c.preview_row_number,
            ranked.c.preview_total,
        )
        .select_from(
            ranked.join(
                identity_table, identity_table.c.id == ranked.c.preview_target_id
            ).join(target, target.c.record_id == identity_table.c.id)
        )
        .subquery()
    )
