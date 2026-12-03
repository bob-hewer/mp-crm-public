"""Authenticated defaults with administrative optimistic replacement."""

from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.fields.phone_defaults import PhoneDefaultsState, validate_phone_defaults
from mp_crm.orm.configuration.phone_defaults import PhoneDefaultsStore
from mp_crm.orm.execution.observer import action_change


class PhoneDefaults:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        store: PhoneDefaultsStore,
    ) -> None:
        self._uow, self._authorization, self._store = uow, authorization, store

    async def get(self, actor: UUID) -> PhoneDefaultsState:
        # SessionHttpBoundary authenticates the actor; editors need defaults even
        # when they cannot edit the shared configuration.
        _ = actor
        return await self._uow.execute(self._store.get, read=True)

    async def replace(
        self, actor: UUID, revision: int, country: str | None, display_format: str
    ) -> PhoneDefaultsState:
        validate_phone_defaults(country, display_format)

        async def operation() -> PhoneDefaultsState:
            await self._authorization.require(actor, "settings", "update")
            result = await self._store.save(revision, country, display_format)
            action_change(
                self._store.uow.session,
                "configuration.phone_defaults",
                "Configuration",
                None,
                {"revision": result.revision, "actorId": str(actor)},
            )
            return result

        return await self._uow.execute(operation)
