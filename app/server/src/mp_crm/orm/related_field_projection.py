"""Project authorized one-hop related values without changing root visibility."""

from sqlalchemy import select, true
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.sql.selectable import FromClause

from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.record_fields import record_field_column
from mp_crm.orm.record_selection import visibility_predicate
from mp_crm.records.errors import fail_value
from mp_crm.records.selection import DynamicValueScope
from mp_crm.records.storage import identity_table


def related_columns(
    source: FromClause,
    paths: dict[str, DynamicValueScope],
    measure: str | None,
    tables: QueryTables,
) -> tuple[FromClause, dict[str, ColumnElement[object]]]:
    columns: dict[str, ColumnElement[object]] = {}
    groups: dict[str, list[DynamicValueScope]] = {}
    for path in paths.values():
        groups.setdefault(path.path.split(".", 1)[0], []).append(path)
    for group in groups.values():
        field = group[0]
        scope = field.relation_scope
        if scope is None:
            fail_value("Authorized relation scope required")
        edge = tables.relation(scope.relation).alias()
        target = identity_table.alias()
        storage = tables.record(field.definition).alias()
        target_key = edge.c.source_id if scope.reverse else edge.c.target_id
        anchor = edge.c.target_id if scope.reverse else edge.c.source_id
        visibility = next(
            rule for key, rule in scope.targets if key == field.definition.id
        )
        values = (
            select(
                *(
                    record_field_column(storage, p.field, identity=target).label(
                        p.field
                    )
                    for p in group
                )
            )
            .select_from(
                edge.join(target, target.c.id == target_key).join(
                    storage, storage.c.record_id == target.c.id
                )
            )
            .where(
                anchor == identity_table.c.id,
                target.c.object_id == field.definition.id,
                target.c.deleted_at.is_(None),
                visibility_predicate(visibility, target, tables=tables),
            )
            .correlate(identity_table)
        )
        if "target_object_id" in edge.c:
            values = values.where(
                edge.c.target_object_id
                == (identity_table.c.object_id if scope.reverse else target.c.object_id)
            )
        # Several children in the same group contribute one root metric.
        if all(p.path != measure for p in group):
            values = values.distinct()
        projected = values.lateral()
        source = source.outerjoin(projected, true())
        columns.update((p.path, projected.c[p.field]) for p in group)
    return source, columns
