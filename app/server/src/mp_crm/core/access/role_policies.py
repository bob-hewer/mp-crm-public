"""Role-authorized, revision-checked atomic replacement of one role's rules."""

from uuid import UUID

from mp_crm.core.access.administration import (
    CAPABILITIES,
    CAPABILITY_ACTIONS,
    AdministrativeAuthorization,
)
from mp_crm.core.access.errors import PolicyConflictError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import Permission, PolicyChange, PolicyState
from mp_crm.core.access.system_roles import (
    COMMON_ACTIONS,
    COMMON_MODULE,
    COMMON_ROLE_KEY,
    require_mutable_role,
)
from mp_crm.core.access.validation import (
    canonical_rules,
    validate_revision,
    validate_rule,
)
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.operation_scope import record_operation
from mp_crm.records.reader import RecordReader


class RolePolicies:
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
        self, actor_id: UUID, role_id: UUID, *, mutation: bool = False
    ) -> None:
        await self._authorization.require(
            actor_id, "roles", "update" if mutation else "read"
        )
        role = await self._reader.get("Role", role_id)
        if mutation:
            require_mutable_role(role)

    async def catalogue(self, actor_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorization.require(actor_id, "roles", "read")
            definitions = await self._repository.definitions()
            return {
                "capabilities": [
                    {"key": key, "label": label, "actions": CAPABILITY_ACTIONS[key]}
                    for key, label in CAPABILITIES.items()
                ],
                "objects": [
                    {
                        "key": item.key,
                        "persistence": item.persistence,
                        "ownerField": item.owner_field,
                        "groupField": item.group_field,
                        "fields": [
                            {"key": field.key}
                            for field in readable_fields(item)
                            if not field.archived
                        ],
                    }
                    for item in definitions
                    if not item.archived
                ],
            }

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)

    async def get(self, actor_id: UUID, role_id: UUID) -> PolicyState:
        async def operation() -> PolicyState:
            await self._authorize(actor_id, role_id)
            role = await self._reader.get("Role", role_id)
            if role.values.get("systemKey") == COMMON_ROLE_KEY:
                definitions = await self._repository.definitions()
                rules = (
                    Permission(item.key, action, "all")
                    for item in definitions
                    if not item.archived
                    for action in (
                        COMMON_ACTIONS if item.persistence == "physical" else ("read",)
                    )
                )
                return PolicyState(
                    await self._repository.revision(),
                    (COMMON_MODULE, *rules),
                )
            return PolicyState(
                await self._repository.revision(),
                await self._repository.role_policy(role_id),
            )

        with record_operation(frozenset({"User", "Group", "Role"})):
            return await self._uow.execute(operation, read=True)

    async def replace(
        self,
        actor_id: UUID,
        role_id: UUID,
        expected_policy_revision: int,
        permissions: tuple[Permission, ...],
    ) -> PolicyChange:
        async def operation() -> PolicyChange:
            await self._authorize(actor_id, role_id, mutation=True)
            validate_revision(expected_policy_revision)
            revision = await self._repository.revision()
            if revision != expected_policy_revision:
                raise PolicyConflictError
            rules = canonical_rules(permissions)
            current = canonical_rules(await self._repository.role_policy(role_id))
            # Validate the entire candidate before deleting any existing grant.
            for rule in rules:
                # Old clients stored CRUD for every capability. Preserve unchanged,
                # inert entries when another editor changes an object grant; the role
                # editor offers their explicit removal. Never create a new grant.
                capability = rule.object_key.removeprefix("$admin.")
                if (
                    rule in current
                    and rule.object_key.startswith("$admin.")
                    and capability in CAPABILITIES
                    and rule.field_key is None
                    and rule.scope in {"all", "denied"}
                    and rule.action in {"read", "create", "update", "delete"}
                    and rule.action not in CAPABILITY_ACTIONS[capability]
                ):
                    continue
                definition = (
                    None
                    if rule.object_key == "*" or rule.object_key.startswith("$admin.")
                    else await self._repository.definition(rule.object_key)
                )
                validate_rule(rule, definition)
            if current == rules:
                return PolicyChange(revision, changed=False)
            await self._repository.replace_policy(role_id, rules)
            return PolicyChange(await self._repository.advance_revision(), changed=True)

        return await self._uow.execute(operation)
