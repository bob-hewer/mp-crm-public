"""Compile row ACL and relation membership into correlated SQL EXISTS predicates."""

from __future__ import annotations

from typing import TYPE_CHECKING

from sqlalchemy import String, and_, cast, false, or_, select, true
from sqlalchemy.dialects.postgresql import JSONB

from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.relation_candidates import candidate_predicate
from mp_crm.orm.task_locations import task_location_columns
from mp_crm.orm.workflows.tables import (
    human_tasks,
    published_object_key,
    runs,
    versions,
)
from mp_crm.records.storage import (
    identity_table,
    objects_table,
    task_assignment_seen,
    task_list_locations,
)
from mp_crm.records.task_completion import PENDING_WORKFLOW_TASK_STATES
from mp_crm.records.task_context import TASK_OBJECTS

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.sql.elements import ColumnElement
    from sqlalchemy.sql.selectable import FromClause, Select

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.selection import (
        PrivateOwnership,
        RecordSelection,
        RelatedTo,
        ReservationVisibility,
        RowVisibility,
        TaskWorkspaceSelection,
    )
    from mp_crm.relations.models import RelationDefinition


def privacy_predicate(
    rule: PrivateOwnership,
    identity: FromClause = identity_table,
    *,
    tables: QueryTables,
) -> ColumnElement[bool]:
    row = tables.record(rule.owner.source).alias()
    owner = tables.relation(rule.owner).alias()
    owned = (
        select(owner.c.source_id)
        .where(
            owner.c.source_id == row.c.record_id,
            owner.c.target_id == rule.actor_id,
        )
        .correlate(row)
        .exists()
    )
    hidden = select(row.c.record_id).where(row.c[rule.flag].is_(True), ~owned)
    if rule.membership is None:
        hidden = hidden.where(row.c.record_id == identity.c.id)
    else:
        membership = tables.relation(rule.membership).alias()
        hidden = hidden.select_from(
            row.join(membership, membership.c.target_id == row.c.record_id)
        ).where(membership.c.source_id == identity.c.id)
    visible = ~hidden.correlate(identity).exists()
    if rule.crm_contexts is None or rule.parent is None:
        return visible
    return and_(
        visible,
        _task_context_visible(
            identity, tables, rule.crm_contexts, rule.parent, rule.context_visibility
        ),
    )


def _task_context_visible(
    identity: FromClause,
    tables: QueryTables,
    contexts_relation: RelationDefinition,
    parents_relation: RelationDefinition,
    targets: tuple[tuple[UUID, RowVisibility], ...],
) -> ColumnElement[bool]:
    """Apply the same source visibility to the ordinary hierarchy and workflow waits."""
    contexts = tables.relation(contexts_relation).alias()
    parents = tables.relation(parents_relation).alias()
    blocked = select(contexts.c.source_id.label("id"))
    if targets:
        allowed = tables.relation(contexts_relation).alias()
        target = identity_table.alias()
        readable = or_(
            *(
                and_(
                    allowed.c.target_object_id == object_id,
                    visibility_predicate(scope, target, tables=tables),
                )
                for object_id, scope in targets
            )
        )
        blocked = blocked.where(
            ~select(1)
            .select_from(allowed.join(target, target.c.id == allowed.c.target_id))
            .where(
                allowed.c.source_id == contexts.c.source_id,
                target.c.deleted_at.is_(None),
                readable,
            )
            .correlate(contexts)
            .exists()
        )
    # An unbound task in a CRM list still requires access to that object.
    blocked_lists = select(task_list_locations.c.task_id.label("id")).where(
        task_list_locations.c.kind == "crm",
        task_list_locations.c.crm_id.not_in([object_id for object_id, _ in targets]),
    )
    workflow_sources = (
        select(human_tasks.c.id.label("id"))
        .select_from(
            human_tasks.join(runs, runs.c.id == human_tasks.c.run_id)
            .join(versions, versions.c.id == runs.c.version_id)
            .outerjoin(objects_table, objects_table.c.key == published_object_key)
        )
        .where(published_object_key.not_in(TASK_OBJECTS))
    )
    if targets:
        source_row = identity_table.alias()
        allowed_source = or_(
            *(
                and_(
                    objects_table.c.id == key,
                    visibility_predicate(scope, source_row, tables=tables),
                )
                for key, scope in targets
            )
        )
        visible_source = (
            select(1)
            .select_from(source_row)
            .where(
                source_row.c.object_id == objects_table.c.id,
                source_row.c.deleted_at.is_(None),
                _workflow_input_contains(source_row),
                allowed_source,
            )
            .correlate(objects_table, runs)
            .exists()
        )
        workflow_sources = workflow_sources.where(~visible_source)
    # Retention may have erased the origin of an existing workflow projection.
    # Keep its descendants private until source access can be established.
    task = tables.record(contexts_relation.source).alias()
    if "workflowStatus" in task.c:
        has_provenance = (
            select(1)
            .select_from(human_tasks.join(runs, runs.c.id == human_tasks.c.run_id))
            .where(
                human_tasks.c.id == task.c.record_id, runs.c.history_purged_at.is_(None)
            )
            .correlate(task)
            .exists()
        )
        detached = select(task.c.record_id).where(
            task.c.workflowStatus.is_not(None), ~has_provenance
        )
        roots = blocked.union(blocked_lists, workflow_sources, detached).subquery()
    else:
        roots = blocked.union(blocked_lists, workflow_sources).subquery()
    linked = select(roots.c.id).cte(recursive=True)
    source_task = identity_table.alias()
    workflow_edges = (
        select(human_tasks.c.id.label("child"), source_task.c.id.label("parent"))
        .select_from(
            human_tasks.join(runs, runs.c.id == human_tasks.c.run_id)
            .join(versions, versions.c.id == runs.c.version_id)
            .join(source_task, _workflow_input_contains(source_task))
        )
        .where(published_object_key == "Task")
    )
    edges = (
        select(parents.c.source_id.label("child"), parents.c.target_id.label("parent"))
        .union_all(workflow_edges)
        .subquery()
    )
    descendants = linked.union(
        select(edges.c.child).join(linked, edges.c.parent == linked.c.id)
    )
    return identity.c.id.not_in(select(descendants.c.id))


def _workflow_input_contains(identity: FromClause) -> ColumnElement[bool]:
    inputs = cast(runs.c.checkpoint_json, JSONB)["inputs"]
    record_id = cast(identity.c.id, String)
    return or_(
        inputs["recordId"].astext == record_id,
        inputs["recordIds"].bool_op("?")(record_id),
    )


def reservation_predicate(
    rule: ReservationVisibility, identity: FromClause, tables: QueryTables
) -> ColumnElement[bool]:
    def permitted(
        link: RelationDefinition, booking: RelationDefinition | None = None
    ) -> ColumnElement[bool]:
        task_link = tables.relation(link).alias()
        task = identity_table.alias()
        joined = task_link.join(task, task_link.c.target_id == task.c.id)
        source = task_link.c.source_id
        if booking is not None:
            session_link = tables.relation(booking).alias()
            joined = joined.join(
                session_link, session_link.c.target_id == task_link.c.source_id
            )
            source = session_link.c.source_id
        denied = or_(
            task.c.deleted_at.is_not(None),
            ~visibility_predicate(rule.visible_task, task, tables=tables),
        )
        return (
            ~select(1)
            .select_from(joined)
            .where(source == identity.c.id, denied)
            .correlate(identity)
            .exists()
        )

    return (
        and_(permitted(rule.task), permitted(rule.booking_task, rule.booking))
        if rule.booking_task
        else permitted(rule.task)
    )


def visibility_predicate(
    rule: RowVisibility,
    identity: FromClause = identity_table,
    *,
    tables: QueryTables | None = None,
) -> ColumnElement[bool]:
    tables = tables or QueryTables()
    alternatives: list[ColumnElement[bool]] = []
    for match in rule.alternatives:
        if not match.target_ids:
            continue
        table = tables.relation(match.relation).alias()
        alternatives.append(
            select(table.c.source_id)
            .where(
                table.c.source_id == identity.c.id,
                table.c.target_id.in_(match.target_ids),
            )
            .correlate(identity)
            .exists()
        )
    scoped = (
        true()
        if rule.unrestricted
        else (or_(*alternatives) if alternatives else false())
    )
    if rule.reservation is not None:
        scoped = and_(scoped, reservation_predicate(rule.reservation, identity, tables))
    return (
        and_(scoped, privacy_predicate(rule.privacy, identity, tables=tables))
        if rule.privacy is not None
        else scoped
    )


def related_predicate(
    definition: ObjectDefinition,
    related: RelatedTo,
    *,
    tables: QueryTables | None = None,
) -> ColumnElement[bool]:
    tables = tables or QueryTables()
    relation = related.relation
    table = tables.relation(relation)
    if related.reverse:
        conditions = [
            table.c.source_id == identity_table.c.id,
            table.c.target_id == related.anchor.record_id,
        ]
        if definition.key != relation.source.key:
            return false()
        if "target_object_id" in table.c:
            conditions.append(
                table.c.target_object_id
                == relation.target(related.anchor.object_key).id
            )
    else:
        relation.target(definition.key)
        conditions = [
            table.c.target_id == identity_table.c.id,
            table.c.source_id == related.anchor.record_id,
        ]
        if "target_object_id" in table.c:
            conditions.append(table.c.target_object_id == definition.id)
    return (
        select(table.c.source_id).where(*conditions).correlate(identity_table).exists()
    )


def selection_predicate(  # noqa: C901 - independent SQL selection restrictions
    definition: ObjectDefinition,
    selection: RecordSelection | None,
    *,
    tables: QueryTables | None = None,
) -> ColumnElement[bool]:
    tables = tables or QueryTables()
    if selection is None:
        return true()
    visibility = [
        visibility_predicate(rule, tables=tables) for rule in selection.visibility
    ]
    clauses = [_task_membership(selection.task_workspace, tables)]
    if selection.reservation is not None:
        clauses.append(
            reservation_predicate(selection.reservation, identity_table, tables)
        )
    if selection.privacy is not None:
        clauses.append(privacy_predicate(selection.privacy, tables=tables))
    if not selection.related_or_visible:
        clauses.extend(visibility)
    if selection.trashed_only:
        clauses.append(identity_table.c.deleted_at.is_not(None))
    if selection.record_ids is not None:
        clauses.append(identity_table.c.id.in_(selection.record_ids))
    if selection.after_id is not None:
        clauses.append(identity_table.c.id > selection.after_id)
    if selection.candidates is not None:
        clauses.append(
            candidate_predicate(definition, selection.candidates, tables=tables)
        )
    if selection.related is not None:
        membership = related_predicate(definition, selection.related, tables=tables)
        clauses.append(
            or_(membership, and_(*visibility) if visibility else false())
            if selection.related_or_visible
            else membership
        )
    elif selection.related_or_visible:
        # The broadened branch is meaningful only alongside a validated endpoint.
        return false()
    if selection.tree_parent is not None:
        # A visible child only disappears from this page if its direct parent
        # can actually be expanded in the same authorized workspace.
        from_clause = tables.relation(selection.tree_parent).alias()
        parents = (
            select(identity_table.c.id)
            .where(
                identity_table.c.object_id == definition.id,
                identity_table.c.deleted_at.is_(None),
                *clauses,
            )
            .correlate(None)
        )
        clauses.append(
            ~select(from_clause.c.source_id)
            .where(
                from_clause.c.source_id == identity_table.c.id,
                from_clause.c.target_id.in_(parents),
            )
            .correlate(identity_table)
            .exists()
        )
    return and_(*clauses)


def _task_membership(
    workspace: TaskWorkspaceSelection | None, tables: QueryTables
) -> ColumnElement[bool]:
    if workspace is None:
        return true()
    location = task_location_columns(workspace.lists, workspace.contexts, tables)
    if workspace.list_id is not None:
        return and_(
            _board_membership(workspace, tables),
            location.kind == "list",
            task_list_rank(workspace, tables, membership=True).exists(),
        )
    if workspace.crm_id is not None:
        return and_(
            _board_membership(workspace, tables),
            location.kind == "crm",
            location.crm_id == workspace.crm_id,
            _visible_crm_link(workspace, tables),
        )
    return _task_inbox(workspace, tables, location.kind == "inbox")


def _board_membership(
    workspace: TaskWorkspaceSelection, tables: QueryTables
) -> ColumnElement[bool]:
    if not workspace.backlog and workspace.board_id is None:
        return true()
    task = tables.record(workspace.lists.source).alias()
    return (
        select(task.c.record_id)
        .where(
            task.c.record_id == identity_table.c.id,
            task.c.boardId.is_(None)
            if workspace.backlog
            else task.c.boardId == str(workspace.board_id),
        )
        .correlate(identity_table)
        .exists()
    )


def _visible_crm_link(
    workspace: TaskWorkspaceSelection, tables: QueryTables
) -> ColumnElement[bool]:
    contexts = tables.relation(workspace.contexts).alias()
    target = identity_table.alias()
    context_match = (
        select(contexts.c.source_id)
        .select_from(contexts.join(target, target.c.id == contexts.c.target_id))
        .where(
            contexts.c.source_id == identity_table.c.id,
            contexts.c.target_object_id == workspace.crm_id,
            target.c.deleted_at.is_(None),
        )
        .correlate(identity_table)
    )
    if workspace.target_visibility is not None:
        context_match = context_match.where(
            visibility_predicate(workspace.target_visibility, target, tables=tables)
        )
    has_owner = (
        select(contexts.c.source_id)
        .where(
            contexts.c.source_id == identity_table.c.id,
        )
        .correlate(identity_table)
        .exists()
    )
    return or_(~has_owner, context_match.exists())


def _task_inbox(
    workspace: TaskWorkspaceSelection,
    tables: QueryTables,
    ordinary: ColumnElement[bool],
) -> ColumnElement[bool]:
    if workspace.workflow_assignee is None:
        return ordinary
    assigned = tables.relation(workspace.workflow_assignee).alias()
    task = tables.record(workspace.workflow_assignee.source).alias()
    state = task.c.workflowStatus
    assigned_here = (
        select(assigned.c.source_id)
        .where(
            assigned.c.source_id == task.c.record_id,
            assigned.c.target_id == workspace.actor_id,
        )
        .correlate(task)
        .exists()
    )
    seen = (
        select(task_assignment_seen.c.task_id)
        .where(
            task_assignment_seen.c.task_id == task.c.record_id,
            task_assignment_seen.c.assignee == workspace.actor_id,
        )
        .correlate(task)
        .exists()
    )
    state_for_record = (
        select(state)
        .where(task.c.record_id == identity_table.c.id)
        .correlate(identity_table)
        .scalar_subquery()
    )
    assigned_inbox = (
        select(task.c.record_id)
        .where(
            task.c.record_id == identity_table.c.id,
            assigned_here,
            or_(
                state.in_(PENDING_WORKFLOW_TASK_STATES),
                ~seen,
            ),
        )
        .correlate(identity_table)
        .exists()
    )
    return or_(and_(state_for_record.is_(None), ordinary), assigned_inbox)


def task_list_rank(
    workspace: TaskWorkspaceSelection, tables: QueryTables, *, membership: bool = False
) -> Select[tuple[int | None]]:
    if workspace.list_id is None:
        raise AssertionError
    edge = tables.relation(workspace.lists).alias()
    query = (
        select(edge.c.manual_rank)
        .where(
            edge.c.source_id == identity_table.c.id,
            edge.c.target_id == workspace.list_id,
        )
        .correlate(identity_table)
    )
    if membership:
        target = identity_table.alias()
        query = query.join(target, target.c.id == edge.c.target_id).where(
            target.c.deleted_at.is_(None)
        )
        if workspace.target_visibility is not None:
            query = query.where(
                visibility_predicate(workspace.target_visibility, target, tables=tables)
            )
    return query
