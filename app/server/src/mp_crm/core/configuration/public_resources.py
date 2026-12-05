"""Current-user resource reads through the existing access and navigation services."""

from typing import cast
from uuid import UUID

from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.projection import (
    project_navigation,
    project_translations,
)
from mp_crm.core.configuration.translation_parameters import factory_message
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.profiling import measured
from mp_crm.core.metadata.effective_catalogue import EffectiveCatalogue
from mp_crm.presentation.navigation import Navigation


class PublicResources:
    def __init__(
        self,
        uow: IUnitOfWork,
        repository: IConfigurationRepository,
        catalogue: EffectiveCatalogue,
        navigation: Navigation,
    ) -> None:
        self._uow = uow
        self._repository = repository
        self._catalogue = catalogue
        self._navigation = navigation

    async def navigation(self, actor_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            resources = await self._repository.resources()
            entries = resources["navigation"]
            base = await self._navigation.get(actor_id, configured=entries is not None)
            if entries is None:
                return base | {"configured": False}
            available = {
                str(item["objectKey"]): item
                for item in cast("list[dict[str, object]]", base["entries"])
            }
            return base | {
                "configured": True,
                "entries": project_navigation(
                    cast("list[dict[str, object]]", entries), available
                ),
            }

        return await self._uow.execute(operation, read=True)

    @measured("translations")
    async def translations(self, actor_id: UUID, locale: str) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            catalogue = await self._catalogue.get(actor_id, projection="field_keys")
            resources = await self._repository.resources()
            result = project_translations(
                cast("dict[str, object]", resources["translations"]),
                locale,
                cast("list[dict[str, object]]", catalogue["objects"]),
            )
            common = cast("dict[str, object]", result["common"])
            language = "ru" if locale.split("-", maxsplit=1)[0] == "ru" else "en"
            for key in ("notificationPushTitle", "notificationPushBody"):
                if f"ui.{key}" not in common:
                    text = factory_message(language, key)
                    if text is not None:
                        common[f"ui.{key}"] = text
            return result

        return await self._uow.execute(operation, read=True)
