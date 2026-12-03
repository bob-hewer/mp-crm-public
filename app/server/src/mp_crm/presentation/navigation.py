"Build navigation from applied metadata and current object permissions."

from dataclasses import dataclass
from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.operation_state import account_in_operation
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at, is_administrator
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.presentation.ui_projection import public_ui
from mp_crm.relations.graph import RelationGraph


@dataclass(frozen=True, slots=True)
class NavigationPorts:
    accounts: IAccountRepository
    policies: IAccessRepository


class Navigation:
    def __init__(self, uow: IUnitOfWork, ports: NavigationPorts) -> None:
        self._uow = uow
        self._ports = ports

    async def get(
        self, actor_id: UUID, *, configured: bool = False
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            state, actor = await account_in_operation(
                actor_id, self._ports.accounts, self._ports.policies
            )
            if (
                actor is None
                or actor.deleted_at is not None
                or blocked_at(actor) is not None
            ):
                raise AccessDeniedError
            administrator = is_administrator(actor)
            policy = await self._ports.policies.effective_policy(actor_id)
            definitions = await self._ports.policies.definitions()
            groups = await self._ports.policies.active_groups(actor_id)
            graph = (
                state.graph if state.graph is not None else RelationGraph(definitions)
            )
            entries: list[dict[str, object]] = []
            for definition in sorted(
                definitions,
                key=lambda item: (entity_ui(item).navigation.order, item.key),
            ):
                if definition.persistence != "physical" or definition.service_managed:
                    continue
                ui = entity_ui(definition)
                decision = RecordDecision(
                    definition,
                    policy,
                    administrator,
                    actor_id,
                    groups,
                    graph,
                    access_plan=state.plans.get((actor_id, None)),
                )
                if (
                    not configured and not ui.navigation.visible
                ) or not decision.allows("read"):
                    continue
                entries.append(
                    {
                        "objectKey": definition.key,
                        "label": definition.key,
                        "folder": ui.navigation.folder,
                        "order": ui.navigation.order,
                        **public_ui(decision),
                    }
                )
            return {
                "entries": entries,
                "administration": administrator,
                "policyRevision": policy.revision,
            }

        return await self._uow.execute(operation, read=True)
