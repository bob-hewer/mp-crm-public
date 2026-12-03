"""Role-controlled platform capabilities, distinct from generic record CRUD."""

from uuid import UUID

from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.models import PermissionAction, PolicyState
from mp_crm.core.access.operation_state import account_in_operation
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at, is_administrator

CAPABILITIES = {
    "crm": "Доступ к CRM и задачнику",
    "tasks": "Доступ к задачнику",
    "settings": "Настройки CRM",
    "users": "Управление пользователями",
    "roles": "Управление ролями и группами",
    "apiKeys": "Выпуск API-ключей",
    "automations": "Автоматизации",
    "actions": "Экшены",
    "sharedFilters": "Управление общими фильтрами",
    "triggers": "Триггеры",
    "webhooks": "Вебхуки",
    "jobs": "Фоновые задания",
    "audit": "Журнал аудита",
}

CAPABILITY_ACTIONS: dict[str, tuple[PermissionAction, ...]] = {
    "crm": ("read",),
    "tasks": ("read",),
    "settings": ("read", "update"),
    "users": ("read", "create", "update"),
    "roles": ("read", "create", "update"),
    "apiKeys": ("read", "create", "update"),
    "automations": ("read", "create", "update"),
    "actions": ("read", "create", "update"),
    "triggers": ("update",),
    "sharedFilters": ("update",),
    "webhooks": ("update",),
    "jobs": ("read", "create", "update"),
    "audit": ("read",),
}


def permits(policy: PolicyState, capability: str, action: str) -> bool:
    if capability == "tasks" and permits(policy, "crm", action):
        return True
    return action in CAPABILITY_ACTIONS.get(capability, ()) and any(
        rule.object_key == f"$admin.{capability}"
        and rule.field_key is None
        and rule.action in {action, "*"}
        and rule.scope == "all"
        for rule in policy.permissions
    )


class AdministrativeAuthorization:
    def __init__(
        self, accounts: IAccountRepository, policies: IAccessRepository
    ) -> None:
        self._accounts = accounts

        self._policies = policies

    async def require(
        self, actor_id: UUID, capability: str, action: PermissionAction = "read"
    ) -> None:
        _, actor = await account_in_operation(actor_id, self._accounts, self._policies)

        if (
            actor is None
            or actor.deleted_at is not None
            or blocked_at(actor) is not None
        ):
            raise IdentityAccessDeniedError

        if is_administrator(actor):
            return

        if capability not in CAPABILITIES or not permits(
            await self._policies.effective_policy(actor_id), capability, action
        ):
            raise IdentityAccessDeniedError
