"""Relation membership against live, visible targets without multiplying root rows."""

from operator import invert

from sqlalchemy import and_, false, func, or_, select
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.sql.selectable import ScalarSelect

from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.record_selection import visibility_predicate
from mp_crm.orm.task_resource_filter import effective_resource
from mp_crm.records.errors import fail_value
from mp_crm.records.filters import TASK_RESOURCE_OPERATORS, RelationFilter
from mp_crm.records.predicate_program import relation_predicate
from mp_crm.records.selection import RecordSelection
from mp_crm.records.storage import identity_table


def relation_filter_predicate(
    item: RelationFilter,
    selection: RecordSelection | None,
    *,
    tables: QueryTables | None = None,
    dynamic_id: ColumnElement[object] | None = None,
    target_key: str | None = None,
) -> ColumnElement[bool]:
    tables = tables or QueryTables()
    scope = (
        next(
            (
                scope
                for scope in selection.relation_filters
                if scope.field == item.field
            ),
            None,
        )
        if selection
        else None
    )
    if scope is None:
        fail_value("Relation filters require an authorized query context")
    if item.operator in TASK_RESOURCE_OPERATORS:
        task = tables.record(scope.relation.source)
        effective = effective_resource(
            scope,
            item.single_reference().record_id,
            identity_table.c.id,
            task.c.boardId,
            tables=tables,
            correlate=(identity_table, task),
        )
        return relation_predicate(item.operator, effective, lambda: ~effective, invert)
    edge = tables.relation(scope.relation).alias()
    target = identity_table.alias()
    anchor_column = edge.c.target_id if scope.reverse else edge.c.source_id
    target_column = edge.c.source_id if scope.reverse else edge.c.target_id
    conditions = [
        anchor_column == identity_table.c.id,
        target.c.id == target_column,
        target.c.deleted_at.is_(None),
        or_(
            *(
                and_(
                    target.c.object_id == object_id,
                    visibility_predicate(rule, target, tables=tables),
                )
                for object_id, rule in scope.targets
            )
        ),
    ]
    if item.operator == "has_blocking":
        predecessor = tables.record(scope.relation.source).alias()
        conditions.extend(
            (
                func.coalesce(
                    edge.c.transition_rules["blockCompletion"].as_boolean(), True
                ),
                select(1)
                .where(
                    predecessor.c.record_id == target.c.id,
                    predecessor.c.completed.is_not(True),
                )
                .correlate(target)
                .exists(),
            )
        )
    if "target_object_id" in edge.c:
        conditions.append(
            edge.c.target_object_id
            == (identity_table.c.object_id if scope.reverse else target.c.object_id)
        )
    if dynamic_id is not None:
        conditions.append(
            target.c.id.in_(dynamic_id.element)
            if item.operator in {"in", "not_in"}
            and isinstance(dynamic_id, ScalarSelect)
            else target.c.id == dynamic_id
        )
        if target_key:
            conditions.append(
                target.c.object_id == scope.relation.target(target_key).id
                if not scope.reverse
                else target.c.object_id == scope.relation.source.id
            )
    references = item.references or ((item.reference,) if item.reference else ())
    if item.operator in {"in", "not_in"} and not references and dynamic_id is None:
        return relation_predicate(item.operator, false(), false, invert)
    if references:
        matches: list[ColumnElement[bool]] = []
        for reference in references:
            definition = (
                scope.relation.source
                if scope.reverse
                else scope.relation.target(reference.object_key)
            )
            matches.append(
                and_(
                    target.c.id == reference.record_id,
                    target.c.object_id == definition.id,
                )
            )
        conditions.append(or_(*matches))
    exists = (
        select(edge.c.source_id)
        .select_from(edge.join(target, target.c.id == target_column))
        .where(*conditions)
        .correlate(identity_table)
        .exists()
    )
    return relation_predicate(item.operator, exists, lambda: ~exists, invert)
