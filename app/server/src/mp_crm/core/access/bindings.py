"""Versioned membership/role commands; all endpoint identities are checked."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.errors import AccessValidationError, PolicyConflictError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import (
    BindingKind,
    BindingState,
    PermissionAction,
    PolicyChange,
)
from mp_crm.core.access.validation import validate_revision
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.reader import RecordReader

_ENDPOINTS: dict[BindingKind, tuple[str, str]] = {
    "group_member": ("Group", "User"),
    "user_role": ("User", "Role"),
    "group_role": ("Group", "Role"),
}


class AccessBindings:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        reader: RecordReader,
        repository: IAccessRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._reader = reader
        self._repository = repository

    async def _authorize(
        self, actor_id: UUID, kind: BindingKind, action: PermissionAction = "read"
    ) -> tuple[str, str]:
        await self._authorization.require(actor_id, "roles", action)
        if kind not in _ENDPOINTS:
            message = "Unsupported access binding"
            raise AccessValidationError(message)
        return _ENDPOINTS[kind]

    async def get(
        self, actor_id: UUID, kind: BindingKind, source_id: UUID
    ) -> BindingState:
        async def operation() -> BindingState:
            source, _ = await self._authorize(actor_id, kind)
            await self._reader.get(source, source_id)
            return BindingState(
                kind,
                source_id,
                await self._repository.bindings(kind, source_id),
                await self._repository.revision(),
            )

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)

    async def user_groups(self, actor_id: UUID, user_id: UUID) -> BindingState:
        async def operation() -> BindingState:
            await self._authorize(actor_id, "group_member")
            await self._reader.get("User", user_id)
            return BindingState(
                "group_member",
                user_id,
                await self._repository.member_groups(user_id),
                await self._repository.revision(),
            )

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)

    async def set(self, actor_id: UUID, change: BindingChange) -> PolicyChange:
        kind, source_id, target_id = change.kind, change.source_id, change.target_id
        expected_policy_revision, enabled = (
            change.expected_policy_revision,
            change.enabled,
        )

        async def operation() -> PolicyChange:
            source, target = await self._authorize(actor_id, kind, "update")
            validate_revision(expected_policy_revision)
            if type(enabled) is not bool:
                message = "enabled must be boolean"
                raise AccessValidationError(message)
            revision = await self._repository.revision()
            if revision != expected_policy_revision:
                raise PolicyConflictError
            await self._reader.get(source, source_id)
            await self._reader.get(target, target_id)
            replaced = await self._replace_base(change) if enabled else False
            changed = await self._repository.set_binding(
                kind,
                source_id,
                target_id,
                enabled=enabled,
            )
            changed |= replaced
            if changed:
                revision = await self._repository.advance_revision()
            return PolicyChange(revision, changed)

        return await self._uow.execute(operation)

    async def _replace_base(self, change: BindingChange) -> bool:
        """Replace a singular base assignment in the caller's transaction."""
        kind, source, target = change.kind, change.source_id, change.target_id
        replaced = False
        pairs = (
            [
                (old, target)
                for old in await self._repository.member_groups(target)
                if old != source
            ]
            if kind == "group_member"
            else [
                (source, old)
                for old in await self._repository.bindings(kind, source)
                if old != target
            ]
            if kind == "group_role"
            else []
        )
        for old_source, old_target in pairs:
            replaced |= await self._repository.set_binding(
                kind, old_source, old_target, enabled=False
            )
        return replaced
