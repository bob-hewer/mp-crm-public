"""Server-created row restrictions shared by get, list and count, never HTTP input."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.query import RecordQueryPlan
    from mp_crm.relations.models import (
        RecordReference,
        RelationDefinition,
        RelationEndpoint,
    )


@dataclass(frozen=True, slots=True)
class TargetMatch:
    relation: RelationDefinition
    target_ids: tuple[UUID, ...]


@dataclass(frozen=True, slots=True)
class PrivateOwnership:
    """An owner-only flag, optionally reached through a record's membership."""

    owner: RelationDefinition
    actor_id: UUID | None
    flag: str
    membership: RelationDefinition | None = None
    crm_contexts: RelationDefinition | None = None
    parent: RelationDefinition | None = None
    context_visibility: tuple[tuple[UUID, RowVisibility], ...] = ()


@dataclass(frozen=True, slots=True)
class ReservationVisibility:
    task: RelationDefinition
    visible_task: RowVisibility
    booking: RelationDefinition | None = None
    booking_task: RelationDefinition | None = None


@dataclass(frozen=True, slots=True)
class RowVisibility:
    unrestricted: bool = False
    alternatives: tuple[TargetMatch, ...] = ()
    privacy: PrivateOwnership | None = None
    reservation: ReservationVisibility | None = None


@dataclass(frozen=True, slots=True)
class RelatedTo:
    relation: RelationDefinition
    anchor: RecordReference
    reverse: bool = False


@dataclass(frozen=True, slots=True)
class RelatedToBatch:
    relation: RelationDefinition
    anchors: tuple[RecordReference, ...]
    reverse: bool = False


@dataclass(frozen=True, slots=True)
class RelationCandidates:
    endpoint: RelationEndpoint
    excluded: tuple[RecordReference, ...] = ()
    unique_conflicts: tuple[RecordQueryPlan, ...] = ()


@dataclass(frozen=True, slots=True)
class TaskWorkspaceSelection:
    contexts: RelationDefinition
    lists: RelationDefinition
    target_visibility: RowVisibility | None = None
    workflow_assignee: RelationDefinition | None = None
    actor_id: UUID | None = None
    list_id: UUID | None = None
    crm_id: UUID | None = None
    board_id: UUID | None = None
    backlog: bool = False


@dataclass(frozen=True, slots=True)
class RecordSelection:
    # Each visibility is conjunctive. Alternatives within one visibility are OR.
    visibility: tuple[RowVisibility, ...] = ()
    privacy: PrivateOwnership | None = None
    reservation: ReservationVisibility | None = None
    related: RelatedTo | None = None
    # Trusted relation presentation may also include ordinary readable draft adds.
    related_or_visible: bool = False
    record_ids: tuple[UUID, ...] | None = None
    candidates: RelationCandidates | None = None
    relation_filters: tuple[RelationFilterScope, ...] = ()
    actor_id: UUID | None = None
    dynamic_values: tuple[DynamicValueScope, ...] = ()
    trashed_only: bool = False
    id_order: bool = False
    after_id: UUID | None = None
    task_workspace: TaskWorkspaceSelection | None = None
    tree_parent: RelationDefinition | None = None


@dataclass(frozen=True, slots=True)
class TaskResourceScope:
    board_readable: bool
    allocation_target: RelationDefinition
    allocation_task: RelationDefinition
    allocation_booking: RelationDefinition
    booking_task: RelationDefinition
    allocation_visibility: RowVisibility | None
    booking_visibility: RowVisibility | None


@dataclass(frozen=True, slots=True)
class RelationFilterScope:
    field: str
    relation: RelationDefinition
    reverse: bool
    # Target object id and its server-authorized row visibility.
    targets: tuple[tuple[UUID, RowVisibility], ...]
    task_resource: TaskResourceScope | None = None


@dataclass(frozen=True, slots=True)
class DynamicValueScope:
    path: str
    definition: ObjectDefinition
    field: str
    relation_scope: RelationFilterScope | None = None
    reference_scope: RelationFilterScope | None = None
