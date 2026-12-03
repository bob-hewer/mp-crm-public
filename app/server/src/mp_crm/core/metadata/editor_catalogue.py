"""Server capability descriptors; an editor is not a second field implementation."""

from uuid import UUID

from mp_crm.calculations.specs import FORMULA_TYPES
from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.fields.catalogue import ARRAY_TYPES, SCALAR_TYPES, capabilities
from mp_crm.options.sources import parse_catalogs
from mp_crm.presentation.view_field_options import view_field_options
from mp_crm.records.field_catalogue import envelope_field_sources
from mp_crm.records.system_catalogue import SystemCatalogue


class EditorCatalogue:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        configuration: IConfigurationRepository,
        catalogue: SystemCatalogue,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._configuration = configuration
        self._catalogue = catalogue

    async def get(self, actor_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorization.require(actor_id, "settings")
            current = await self._configuration.export()
            return {
                "formatVersion": 1,
                "envelopeFields": envelope_field_sources(),
                "fieldSettingsPolicy": self._catalogue.field_settings_policy(
                    current.definitions
                ),
                "objectSettingsPolicy": self._catalogue.object_settings_policy(),
                "relationSettingsPolicy": self._catalogue.relation_settings_policy(
                    current.definitions
                ),
                "protectedRelations": self._catalogue.protected_relations(
                    current.definitions
                ),
                "managedFactoryFields": {
                    key: sorted(fields)
                    for key, fields in self._catalogue.managed_factory_fields().items()
                },
                "types": [
                    {
                        "key": kind,
                        "formula": kind in FORMULA_TYPES,
                        "array": kind in ARRAY_TYPES,
                        **capabilities(kind),
                    }
                    for kind in sorted(SCALAR_TYPES - {"image"})
                ],
                "derivedTypes": ["lookup", "rollup"],
                "relationKinds": [
                    "one_to_one",
                    "one_to_many",
                    "many_to_one",
                    "many_to_many",
                    "polymorphic_to_one",
                    "polymorphic_to_many",
                ],
                "editability": [
                    "editable",
                    "read_only",
                    "api_only",
                    "read_only_after_create",
                ],
                "layouts": [
                    "create",
                    "detail",
                    "compact",
                    "mobile_create",
                    "mobile_detail",
                    "list",
                    "kanban",
                ],
                "publication": {
                    "formatVersion": 2,
                    "planRequired": True,
                    "destructiveChanges": False,
                    "requiresSourceArchive": True,
                },
            }

        return await self._uow.execute(operation)

    async def view_fields(
        self, actor_id: UUID, source: object, *, catalogs: object | None = None
    ) -> dict[str, dict[str, list[str]]]:
        async def operation() -> dict[str, dict[str, list[str]]]:
            await self._authorization.require(actor_id, "settings")
            resolved = (
                (await self._configuration.export()).catalogs
                if catalogs is None
                else parse_catalogs(catalogs)
            )
            return view_field_options(source, option_catalogs=resolved)

        return await self._uow.execute(operation)
