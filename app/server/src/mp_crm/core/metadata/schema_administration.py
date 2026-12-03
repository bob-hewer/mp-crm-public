"""Authorized applied-source reads and read-only candidate validation."""

import json
from uuid import UUID

from mp_crm.core.access.administration import AdministrativeAuthorization
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.metadata.i_schema_repository import ISchemaRepository
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_value
from mp_crm.records.schema_plan import source_digest

MAX_BATCH_OBJECTS = 100


class SchemaAdministration:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: AdministrativeAuthorization,
        schema: ISchemaRepository,
        configuration: IConfigurationRepository,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._schema = schema
        self._configuration = configuration

    async def catalogue(self, actor_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorized(actor_id)
            definitions = await self._schema.all()
            return {
                "revision": source_digest(definitions),
                "objects": [
                    {
                        "key": item.key,
                        "persistence": item.persistence,
                        "fieldCount": len(item.fields),
                        "titleField": item.title_field,
                    }
                    for item in definitions
                ],
            }

        return await self._uow.execute(operation)

    async def source(self, actor_id: UUID, key: str) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorized(actor_id)
            definition = await self._schema.get(key)
            # This is an applied snapshot, not a second independently editable store.
            return {
                "definition": json.loads(definition.snapshot),
                "entityRevision": source_digest((definition,)),
            }

        return await self._uow.execute(operation)

    async def preview(
        self, actor_id: UUID, documents: list[dict[str, object]]
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            await self._authorized(actor_id)
            if not 1 <= len(documents) <= MAX_BATCH_OBJECTS:
                fail_value("Schema preview requires between 1 and 100 definitions")
            catalogs = (await self._configuration.export()).catalogs
            definitions = [
                parse_definition(document, option_catalogs=catalogs)
                for document in documents
            ]
            return await self._schema.preview(definitions)

        return await self._uow.execute(operation)

    async def _authorized(self, actor_id: UUID) -> None:
        await self._authorization.require(actor_id, "settings")
