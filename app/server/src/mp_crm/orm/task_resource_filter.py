"""Effective resource membership for task queries and workflow candidate values."""

from uuid import UUID

from sqlalchemy import String, and_, cast, false, func, literal, or_, select
from sqlalchemy.sql.elements import ColumnElement
from sqlalchemy.sql.selectable import FromClause

from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.record_selection import visibility_predicate
from mp_crm.records.errors import fail_value
from mp_crm.records.selection import RelationFilterScope
from mp_crm.records.storage import identity_table, task_boards


def effective_resource(  # noqa: PLR0913 - shared SQL for persisted rows and candidate values.
    scope: RelationFilterScope,
    resource_id: UUID,
    task_id: ColumnElement[UUID] | ColumnElement[UUID | None],
    board_id: ColumnElement[str] | ColumnElement[str | None],
    *,
    tables: QueryTables,
    correlate: tuple[FromClause, ...] = (),
    requested: bool | None = None,
) -> ColumnElement[bool]:
    extra = scope.task_resource
    if extra is None:
        fail_value("Task resource filters require an authorized resource scope")
    target = identity_table.alias()
    requested_edge = tables.relation(scope.relation).alias()
    assigned = (
        select(1)
        .where(
            requested_edge.c.source_id == task_id,
            requested_edge.c.target_id == resource_id,
        )
        .correlate(*correlate)
        .exists()
        if requested is None
        else literal(requested)
    )
    automatic = (
        select(1)
        .where(
            cast(task_boards.c.id, String) == board_id,
            task_boards.c.definition["autoResourceIds"].contains([str(resource_id)]),
        )
        .correlate(*correlate)
        .exists()
        if extra.board_readable
        else false()
    )
    sources = [assigned, automatic]
    if extra.allocation_visibility is not None:
        allocation = identity_table.alias()
        resource = tables.relation(extra.allocation_target).alias()
        direct = tables.relation(extra.allocation_task).alias()
        owner = tables.relation(extra.allocation_booking).alias()
        task = tables.relation(extra.booking_task).alias()
        booking = identity_table.alias()
        through_booking = (
            and_(
                booking.c.id.is_not(None),
                func.coalesce(task.c.target_id, direct.c.target_id) == task_id,
                booking.c.deleted_at.is_(None),
                visibility_predicate(extra.booking_visibility, booking, tables=tables),
            )
            if extra.booking_visibility is not None
            else false()
        )
        sources.append(
            select(1)
            .select_from(
                allocation.join(resource, resource.c.source_id == allocation.c.id)
                .outerjoin(direct, direct.c.source_id == allocation.c.id)
                .outerjoin(owner, owner.c.source_id == allocation.c.id)
                .outerjoin(booking, booking.c.id == owner.c.target_id)
                .outerjoin(task, task.c.source_id == booking.c.id)
            )
            .where(
                allocation.c.deleted_at.is_(None),
                resource.c.target_id == resource_id,
                visibility_predicate(
                    extra.allocation_visibility, allocation, tables=tables
                ),
                or_(
                    and_(owner.c.target_id.is_(None), direct.c.target_id == task_id),
                    through_booking,
                ),
            )
            .correlate(*correlate)
            .exists()
        )
    return (
        select(1)
        .select_from(target)
        .where(
            target.c.id == resource_id,
            target.c.deleted_at.is_(None),
            or_(
                *(
                    and_(
                        target.c.object_id == key,
                        visibility_predicate(rule, target, tables=tables),
                    )
                    for key, rule in scope.targets
                )
            ),
            or_(*sources),
        )
        .correlate(*correlate)
        .exists()
    )
