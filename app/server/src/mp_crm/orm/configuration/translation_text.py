"""Use applied UI wording in durable commands on the caller's transaction."""

import json

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.configuration.projection import translation_overrides
from mp_crm.orm.configuration.tables import resources


async def common_translations(session: AsyncSession, locale: str) -> dict[str, object]:
    raw = await session.scalar(
        select(resources.c.translations_json).where(resources.c.singleton == 1)
    )
    return translation_overrides(
        json.loads(raw) if isinstance(raw, str) else {}, locale
    )
