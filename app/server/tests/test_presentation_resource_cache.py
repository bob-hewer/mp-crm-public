"""A menu edit reuses every previously published layout part."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock
from uuid import uuid4

from mp_crm.core.cache.shared import SharedCache
from mp_crm.orm.presentation.prepared_codec import PreparedPresentation
from mp_crm.orm.presentation.resource_cache import PresentationParts, PresentationReader
from mp_crm.presentation.layouts import LayoutDocument

if TYPE_CHECKING:
    from mp_crm.core.cache.key import CacheKey


def test_independent_publishers_share_a_layout_manifest() -> None:
    owner = uuid4()
    detail = LayoutDocument("Example", "detail", "{}")
    listing = LayoutDocument("Example", "list", "{}")
    layouts = {
        (owner, "detail"): detail,
        (owner, "compact"): detail,
        (owner, "list"): listing,
    }
    resources: dict[str, object] = {
        "navigation": None,
        "translations": {},
        "catalogs": [],
        "sourceDigest": None,
    }
    first = PresentationParts().prepare(
        PreparedPresentation("same", layouts, resources)
    )
    second = PresentationParts().prepare(
        PreparedPresentation("same", dict(reversed(layouts.items())), resources)
    )
    assert first == second


def test_menu_update_writes_only_navigation_and_revision() -> None:
    async def scenario() -> None:
        cache = AsyncMock(spec=SharedCache)
        parts = PresentationParts()
        reader = PresentationReader()
        stored: dict[CacheKey, bytes] = {}
        cache.get.side_effect = stored.get
        layouts = {(uuid4(), "list"): LayoutDocument("Example", "list", "{}")}
        resources: dict[str, object] = {
            "navigation": None,
            "translations": {},
            "catalogs": [],
            "sourceDigest": "old",
        }
        first = parts.prepare(PreparedPresentation("first", layouts, resources))
        assert await parts.write(cache)
        stored.update(
            (call.args[0], call.args[1]) for call in cache.put.await_args_list
        )
        assert await reader.restore(cache, "first", first) is not None
        cache.reset_mock()
        resources = resources | {
            "navigation": [{"label": "Menu"}],
            "sourceDigest": "new",
        }
        second = parts.prepare(PreparedPresentation("second", layouts, resources))
        assert await parts.write(cache)
        written = {call.args[1] for call in cache.put.await_args_list}
        stored.update(
            (call.args[0], call.args[1]) for call in cache.put.await_args_list
        )
        state = await reader.restore(cache, "second", second)
        assert state is not None
        assert state.layouts == layouts
        assert {stored[call.args[0]] for call in cache.get.await_args_list} == written
        assert written == {b'[{"label":"Menu"}]', b'"new"'}

    asyncio.run(scenario())
