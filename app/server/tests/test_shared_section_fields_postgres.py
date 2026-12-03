"""Exercise shared section fields through publication and schema verification."""

from __future__ import annotations

import json
from typing import TYPE_CHECKING

import pytest
from sqlalchemy import select

from mp_crm.orm.presentation.schema import PresentationSchema
from mp_crm.orm.presentation.tables import REVISION, layouts, marker
from mp_crm.presentation.layout_queries import LayoutQueries
from tests.presentation_support import ENTITY, apply
from tests.test_identity_postgres import run_identity_scenario
from tests.test_shared_section_fields import field, layout, section, sections, variant

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_published_shared_fields_survive_schema_reinstall() -> None:
    async def scenario(h: IdentityHarness) -> None:
        admin = await h.bootstrap()
        old = layout(
            variant([section("details", [field("name")], [["name"]])]),
            variant([section("details", [field("status")], [["status"]])]),
        )
        await apply(h, layouts=(old,))
        key = layouts.c.kind == "detail"
        async with h.database.engine.begin() as conn:
            published = await conn.scalar(select(layouts.c.source_json).where(key))
            assert published is not None
            expected = json.loads(published)
            assert expected != old
        queries = await h.container.get(LayoutQueries)
        read = await queries.get(admin.id, ENTITY, "detail")
        assert sections(read)[0]["widgets"] == sections(expected)[0]["widgets"]
        async with h.database.engine.begin() as conn:
            assert not await PresentationSchema.install(conn)
            assert await conn.scalar(select(marker.c.revision)) == REVISION
            assert (
                await conn.scalar(select(layouts.c.source_json).where(key)) == published
            )

    run_identity_scenario(scenario)
