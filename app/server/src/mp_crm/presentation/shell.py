"""Authenticated shell data without fabricated dashboard metrics."""

from uuid import UUID

from mp_crm.core.access.self_profile import SelfProfile
from mp_crm.core.configuration.public_resources import PublicResources
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.records.serialization import record_payload


class ShellBootstrap:
    def __init__(
        self,
        uow: IUnitOfWork,
        profile: SelfProfile,
        preferences: UserPreferences,
        navigation: PublicResources,
    ) -> None:
        self._uow = uow
        self._profile = profile
        self._preferences = preferences
        self._navigation = navigation

    async def get(self, actor_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            preference = await self._preferences.get(actor_id)
            return {
                "user": record_payload(await self._profile.project(actor_id)),
                "preferences": {
                    "version": preference.version,
                    "values": preference.values,
                    "recovered": preference.recovered,
                },
                "navigation": await self._navigation.navigation(actor_id),
                "dashboard": {"widgets": []},
            }

        return await self._uow.execute(operation, read=True)
