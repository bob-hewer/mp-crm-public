"""Expose the one registry/applier through an application-independent schema port."""

from mp_crm.orm import SqlAlchemyUnitOfWork
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier


class SchemaRepository:
    def __init__(
        self, uow: SqlAlchemyUnitOfWork, registry: Registry, applier: SchemaApplier
    ) -> None:
        self._uow = uow
        self._registry = registry
        self._applier = applier

    async def all(self) -> tuple[ObjectDefinition, ...]:
        return tuple(await self._registry.all(self._uow.session))

    async def get(self, key: str) -> ObjectDefinition:
        return await self._registry.get(self._uow.session, key)

    async def preview(self, definitions: list[ObjectDefinition]) -> dict[str, object]:
        connection = await self._uow.session.connection()
        return await self._applier.preview_definitions(connection, definitions)
