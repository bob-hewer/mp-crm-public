"""Enumerate only currently readable definitions; no cross-user cached projection."""

from typing import Literal
from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.operation_state import account_in_operation
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.profiling import measured
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.user_state import blocked_at, is_administrator
from mp_crm.relations.graph import RelationGraph


class EffectiveCatalogue:
    def __init__(
        self,
        uow: IUnitOfWork,
        accounts: IAccountRepository,
        policies: IAccessRepository,
        metadata: AuthorizedMetadata,
    ) -> None:
        self._uow = uow
        self._accounts = accounts
        self._policies = policies
        self._metadata = metadata

    @measured("catalogue")
    async def get(
        self,
        actor_id: UUID,
        *,
        projection: Literal["full", "field_keys"] = "full",
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            state, actor = await account_in_operation(
                actor_id, self._accounts, self._policies
            )
            if (
                actor is None
                or actor.deleted_at is not None
                or blocked_at(actor) is not None
            ):
                raise AccessDeniedError
            admin = is_administrator(actor)
            policy = await self._policies.effective_policy(actor_id)
            definitions = await self._policies.definitions()
            groups = await self._policies.active_groups(actor_id)
            graph = (
                state.graph if state.graph is not None else RelationGraph(definitions)
            )
            objects: list[dict[str, object]] = []
            for definition in sorted(definitions, key=lambda item: item.key):
                if definition.archived:
                    continue
                decision = RecordDecision(
                    definition,
                    policy,
                    admin,
                    actor_id,
                    groups,
                    graph,
                    access_plan=state.plans.get((actor_id, None)),
                )
                if not decision.allows("read"):
                    continue
                objects.append(
                    await self._metadata.get(
                        actor_id, definition.key, projection=projection
                    )
                )
            return {
                "objects": objects,
                "administrator": admin,
                "policyRevision": policy.revision,
            }

        return await self._uow.execute(operation, read=True)
