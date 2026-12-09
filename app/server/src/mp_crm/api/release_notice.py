"""Informational update distance from the public MP CRM release feed."""

from __future__ import annotations

import asyncio
from importlib.metadata import version
from time import monotonic
from typing import TYPE_CHECKING, Literal, TypedDict

import httpx
from dishka.integrations.fastapi import DishkaRoute, FromDishka
from fastapi import APIRouter

from mp_crm.core.config import Environment, Settings
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.product_version import product_version, version_parts

if TYPE_CHECKING:
    from collections.abc import Sequence

_Channel = Literal["preview", "beta", "stable"]
_RELEASES_URL = "https://api.github.com/repos/bob-hewer/mp-crm-public/releases"
_PAGE_SIZE = 100


class ReleaseSummary(TypedDict):
    installed: str
    latest: str | None
    behind: int | None
    channel: _Channel


def _channel(release: str) -> _Channel:
    major, _, _, _, iteration = version_parts(release)
    if iteration:
        return "preview"
    return "beta" if major == 0 else "stable"


def _published(entry: object, channel: _Channel) -> str | None:
    if not is_string_object(entry) or entry.get("draft") is True:
        return None
    tag = entry.get("tag_name")
    if not isinstance(tag, str) or not tag.startswith("v"):
        return None
    release = tag[1:]
    try:
        if product_version(release) != release or _channel(release) != channel:
            return None
    except IdentitySchemaError:
        return None
    return release if entry.get("prerelease") is (channel != "stable") else None


def release_summary(installed: str, entries: Sequence[object] | None) -> ReleaseSummary:
    channel = _channel(installed)
    relevant = sorted(
        {
            value
            for entry in entries or ()
            if (value := _published(entry, channel)) is not None
        },
        key=version_parts,
    )
    return {
        "installed": installed,
        "latest": relevant[-1] if relevant else None,
        "behind": (
            sum(version_parts(value) > version_parts(installed) for value in relevant)
            if entries is not None
            else None
        ),
        "channel": channel,
    }


class _ReleaseFeed:
    def __init__(self) -> None:
        self._lock = asyncio.Lock()
        self._expires = 0.0
        self._entries: list[object] | None = None

    async def get(self) -> list[object] | None:
        async with self._lock:
            if monotonic() < self._expires:
                return self._entries
            try:
                async with asyncio.timeout(5), httpx.AsyncClient() as client:
                    self._entries = await self._download(client)
            except TimeoutError, httpx.HTTPError, ValueError:
                self._expires = monotonic() + 60
            else:
                self._expires = monotonic() + 3600
            return self._entries

    @staticmethod
    async def _download(client: httpx.AsyncClient) -> list[object]:
        result: list[object] = []
        page = 1
        while True:
            response = await client.get(
                _RELEASES_URL,
                params={"per_page": _PAGE_SIZE, "page": page},
                headers={"Accept": "application/vnd.github+json"},
            )
            response.raise_for_status()
            batch: object = response.json()
            if not is_object_array(batch):
                message = "GitHub release feed is not a list"
                raise ValueError(message)
            result.extend(batch)
            if len(batch) < _PAGE_SIZE:
                return result
            page += 1


router = APIRouter(route_class=DishkaRoute)
_feed = _ReleaseFeed()


@router.get("/api/version", include_in_schema=False)
async def installed_version(settings: FromDishka[Settings]) -> ReleaseSummary:
    installed = product_version(version("mp-crm-server"))
    entries = await _feed.get() if settings.env is Environment.PRODUCTION else None
    return release_summary(installed, entries)
