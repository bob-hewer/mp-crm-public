from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.orm.integrations.tables import METADATA


class IntegrationEventSchema:
    @staticmethod
    async def install(connection: AsyncConnection) -> None:
        await connection.run_sync(METADATA.create_all)
