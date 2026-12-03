"""Security command/value contracts, not Group/Role entity field schemas."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult

type AccessEntity = Literal["Group", "Role"]
type BindingKind = Literal["group_member", "user_role", "group_role"]
type RecordAction = Literal[
    "read",
    "create",
    "update",
    "archive",
    "restore",
    "delete",
    "relate",
    "assign",
    "read_feed",
    "comment",
    "attach",
]
type PermissionAction = Literal[
    "read",
    "create",
    "update",
    "archive",
    "restore",
    "delete",
    "write",
    "relate",
    "assign",
    "read_feed",
    "comment",
    "attach",
    "*",
]
type PermissionScope = Literal["denied", "own", "group", "all"]


@dataclass(frozen=True, slots=True)
class Permission:
    object_key: str
    action: PermissionAction
    scope: PermissionScope
    field_key: str | None = None


@dataclass(frozen=True, slots=True)
class PolicyState:
    revision: int
    permissions: tuple[Permission, ...]
    roles: tuple[tuple[Permission, ...], ...] = ()


@dataclass(frozen=True, slots=True)
class PolicyChange:
    revision: int
    changed: bool


@dataclass(frozen=True, slots=True)
class BindingState:
    kind: BindingKind
    source_id: UUID
    target_ids: tuple[UUID, ...]
    revision: int


@dataclass(frozen=True, slots=True)
class TaskWorkspaceQuery:
    # Neither value means Inbox. One selects a configured CRM or user list.
    object_key: str | None = None
    list_id: UUID | None = None
    board_id: UUID | None = None
    backlog: bool = False


@dataclass(frozen=True, slots=True)
class RecordQuery:
    limit: int = 50
    offset: int = 0
    filters: object | None = None
    sort_field: str | None = None
    sort_direction: str = "asc"
    search: str | None = None
    task_workspace: TaskWorkspaceQuery | None = None
    task_tree_roots: bool = False


@dataclass(frozen=True, slots=True)
class RecordPage:
    items: tuple[RecordResult, ...]
    total: int
    policy_revision: int


@dataclass(frozen=True, slots=True)
class RecordIdentityPage:
    ids: tuple[UUID, ...]
    total: int
    policy_revision: int
