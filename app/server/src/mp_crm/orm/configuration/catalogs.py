"""Bulk catalog resource reads used only while compiling an applied snapshot."""

import json

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession

from mp_crm.options.models import Catalog
from mp_crm.options.sources import parse_catalogs
from mp_crm.orm.configuration.tables import resources


async def read_catalogs(
    executor: AsyncConnection | AsyncSession,
) -> tuple[Catalog, ...]:
    raw = (
        await executor.execute(
            select(resources.c.catalogs_json).where(resources.c.singleton == 1)
        )
    ).scalar_one()
    return parse_catalogs(json.loads(raw))
