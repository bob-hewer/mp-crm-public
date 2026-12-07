"""Read applied resource snapshots using the shared active session."""

from uuid import UUID

from sqlalchemy import select

from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.orm.calculations.locking import is_read_operation
from mp_crm.orm.presentation.publication_runtime import PresentationPublicationRuntime
from mp_crm.orm.presentation.tables import layouts
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.layouts import LayoutDocument
from mp_crm.records.storage import objects_table


class LayoutRepository:
    def __init__(self, uow: SqlAlchemyUnitOfWork) -> None:
        self._uow = uow
        self._publication: PresentationPublicationRuntime | None = None

    def configure_publication(
        self, publication: PresentationPublicationRuntime
    ) -> None:
        self._publication = publication

    async def prepared(self, object_id: UUID, kind: str) -> LayoutDocument | None:
        if self._publication is None or not is_read_operation(self._uow.session):
            return None
        document = (await self._publication.current()).layouts.get((object_id, kind))
        if document is None:
            raise ConfigurationUnavailableError
        return document

    async def get(self, object_id: UUID, kind: str) -> LayoutDocument | None:
        if self._publication is not None and is_read_operation(self._uow.session):
            return await self.prepared(object_id, kind)
        return await self.source(object_id, kind)

    async def source(self, object_id: UUID, kind: str) -> LayoutDocument | None:
        """Read the committed document even while a prepared UI cache catches up."""
        row = (
            await self._uow.session.execute(
                select(layouts.c.kind, layouts.c.source_json, objects_table.c.key)
                .join(objects_table, objects_table.c.id == layouts.c.object_id)
                .where(layouts.c.object_id == object_id, layouts.c.kind == kind)
            )
        ).one_or_none()
        return (
            None if row is None else LayoutDocument(row.key, row.kind, row.source_json)
        )
