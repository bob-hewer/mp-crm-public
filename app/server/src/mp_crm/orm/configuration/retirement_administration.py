"""Administrative decisions for recoverable data omitted from the editable schema."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.configuration.field_retirements import (
    RetirementDecision,
    list_pending,
    resolve_retirement,
)
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry
from mp_crm.records.system_catalogue import SystemCatalogue


class FieldRetirementAdministration:
    def __init__(  # noqa: PLR0913 - application transaction and storage collaborators
        self,
        uow: SqlAlchemyUnitOfWork,
        transaction: IUnitOfWork,
        repository: IConfigurationRepository,
        authorization: AdministrativeAuthorization,
        registry: Registry,
        catalogue: SystemCatalogue,
    ) -> None:
        self.uow, self.repository = uow, repository
        self.authorization, self.registry = authorization, registry
        self.catalogue = catalogue
        self._transaction = transaction

    def _protected(self, bundle: ConfigurationBundle) -> dict[str, frozenset[str]]:
        return {
            key: frozenset(fields)
            for key, fields in self.catalogue.field_settings_policy(
                bundle.definitions
            ).items()
        }

    async def pending(self, actor_id: UUID) -> dict[str, object]:
        return await self._transaction.execute(
            lambda: self._pending(actor_id), read=True
        )

    async def _pending(self, actor_id: UUID) -> dict[str, object]:
        await self.authorization.require(actor_id, "settings", "update")
        current = await self.repository.export_operational()
        return {
            "fields": await list_pending(
                self.uow.session, current, self._protected(current)
            )
        }

    async def resolve(
        self, actor_id: UUID, decision: RetirementDecision
    ) -> dict[str, object]:
        return await self._transaction.execute(
            lambda: self._resolve(actor_id, decision)
        )

    async def _resolve(
        self, actor_id: UUID, decision: RetirementDecision
    ) -> dict[str, object]:
        await self.authorization.require(actor_id, "settings", "update")
        current = await self.repository.export_operational()
        protected = self._protected(current)
        self.catalogue.require_lifecycle(
            current.definitions, decision.object_key, "field", decision.field_key
        )
        candidate = await resolve_retirement(
            self.uow.session,
            current,
            decision,
            protected.get(decision.object_key, frozenset()),
        )
        if candidate is not current:
            owner = await self.registry.get(self.uow.session, decision.object_key)
            approved = frozenset({owner.field(decision.field_key).id})
            await self.repository.activate_operational(
                candidate, current.digest, actor_id, approved
            )
        action_change(
            self.uow.session,
            "configuration.retirement." + decision.action,
            decision.object_key,
            None,
            {
                "fieldKey": decision.field_key,
                "targetKey": decision.target_key,
                "actorId": str(actor_id),
            },
        )
        return {"fields": await list_pending(self.uow.session, candidate, protected)}
