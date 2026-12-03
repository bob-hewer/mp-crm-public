"""Resolve one effective workspace list without rewriting legacy relations."""

from dataclasses import dataclass
from uuid import UUID

from sqlalchemy import and_, case, func, literal, select, type_coerce
from sqlalchemy.dialects.postgresql import Insert, insert
from sqlalchemy.sql import ColumnElement, Select

from mp_crm.orm.query_tables import QueryTables
from mp_crm.records.storage import identity_table, task_list_locations
from mp_crm.relations.active_targets import active_targets
from mp_crm.relations.models import RelationDefinition


@dataclass(frozen=True, slots=True)
class TaskLocationColumns:
    kind: ColumnElement[str]
    crm_id: ColumnElement[UUID]
    list_id: ColumnElement[UUID]
    ambiguous: ColumnElement[bool]


def _candidate_ids(
    relation: RelationDefinition, tables: QueryTables, *, crm: bool, active: bool = True
) -> Select[tuple[UUID]]:
    edge = tables.relation(relation).alias()
    target = identity_table.alias()
    key = edge.c.target_object_id if crm else edge.c.target_id
    query: Select[tuple[UUID]] = select(key).where(
        edge.c.source_id == identity_table.c.id
    )
    if active:
        query = query.select_from(
            edge.join(target, target.c.id == edge.c.target_id)
        ).where(target.c.deleted_at.is_(None))
    if active and crm:
        query = query.where(key.in_([item.id for item in active_targets(relation)]))
    return query.distinct().correlate(identity_table)


def _bounded_count(candidates: Select[tuple[UUID]]) -> ColumnElement[int]:
    return (
        select(func.count())
        .select_from(candidates.limit(2).subquery())
        .correlate(identity_table)
        .scalar_subquery()
    )


def task_location_columns(
    lists: RelationDefinition,
    contexts: RelationDefinition,
    tables: QueryTables,
) -> TaskLocationColumns:
    list_candidates = _candidate_ids(lists, tables, crm=False)
    crm_candidates = _candidate_ids(contexts, tables, crm=True)
    list_count = _bounded_count(_candidate_ids(lists, tables, crm=False, active=False))
    crm_count = _bounded_count(_candidate_ids(contexts, tables, crm=True, active=False))
    explicit_kind = (
        select(task_list_locations.c.kind)
        .where(task_list_locations.c.task_id == identity_table.c.id)
        .correlate(identity_table)
        .scalar_subquery()
    )
    explicit_crm = (
        select(task_list_locations.c.crm_id)
        .where(task_list_locations.c.task_id == identity_table.c.id)
        .correlate(identity_table)
        .scalar_subquery()
    )
    inferred = case(
        (list_count + crm_count != 1, "inbox"), (list_count == 1, "list"), else_="crm"
    )
    kind = func.coalesce(explicit_kind, inferred)
    crm_id = type_coerce(
        case(
            (explicit_kind.is_(None), crm_candidates.limit(1).scalar_subquery()),
            else_=explicit_crm,
        ),
        task_list_locations.c.crm_id.type,
    )
    valid_kind = case(
        (and_(kind == "list", _bounded_count(list_candidates) != 1), "inbox"),
        (
            and_(
                kind == "crm",
                (crm_id.not_in([item.id for item in active_targets(contexts)]))
                | (
                    explicit_kind.is_(None)
                    & ~crm_candidates.where(
                        crm_candidates.selected_columns[0] == crm_id
                    ).exists()
                ),
            ),
            "inbox",
        ),
        else_=kind,
    )
    return TaskLocationColumns(
        valid_kind,
        case((valid_kind == "crm", crm_id), else_=None),
        case(
            (valid_kind == "list", list_candidates.limit(1).scalar_subquery()),
            else_=None,
        ),
        and_(explicit_kind.is_(None), list_count + crm_count > 1),
    )


def remember_task_location(task_ids: set[UUID], columns: TaskLocationColumns) -> Insert:
    """Pin the previous inferred choice before unrelated CRM link edits."""
    return (
        insert(task_list_locations)
        .from_select(
            ["task_id", "kind", "crm_id"],
            select(
                identity_table.c.id,
                columns.kind,
                case((columns.kind == "crm", columns.crm_id), else_=None),
            ).where(
                identity_table.c.id.in_(task_ids),
                (columns.kind != "inbox") | columns.ambiguous,
            ),
        )
        .on_conflict_do_nothing()
    )


def set_task_locations(
    task_ids: set[UUID], kind: str, crm_id: UUID | None = None
) -> Insert:
    statement = insert(task_list_locations).values(
        [{"task_id": item, "kind": kind, "crm_id": crm_id} for item in sorted(task_ids)]
    )
    return statement.on_conflict_do_update(
        index_elements=[task_list_locations.c.task_id],
        set_={"kind": literal(kind), "crm_id": statement.excluded.crm_id},
    )
