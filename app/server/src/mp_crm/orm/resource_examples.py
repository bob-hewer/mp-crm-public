"""Install editable example resource sections when the factory object first appears."""

from datetime import UTC, datetime
from uuid import NAMESPACE_URL, uuid5

from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.records.models import ObjectDefinition
from mp_crm.records.storage import identity_table, record_table

FACTORY_RESOURCE_SECTIONS = {
    uuid5(NAMESPACE_URL, "mp-crm:resource-section:" + kind): (kind, name)
    for kind, name in (
        ("place", "Помещения"),
        ("person", "Сотрудники"),
        ("equipment", "Оборудование"),
    )
}


async def seed_resource_sections(
    connection: AsyncConnection, definition: ObjectDefinition
) -> None:
    now = datetime.now(UTC)
    table = record_table(definition)
    for identifier, (kind, name) in FACTORY_RESOURCE_SECTIONS.items():
        await connection.execute(
            identity_table.insert().values(
                id=identifier,
                object_id=definition.id,
                version=1,
                created_at=now,
                updated_at=now,
            )
        )
        await connection.execute(
            table.insert().values(record_id=identifier, kind=kind, name=name)
        )
