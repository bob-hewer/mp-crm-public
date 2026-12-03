"""Content-addressed parts of a prepared presentation, shared across UI revisions."""

from __future__ import annotations

import asyncio
import hashlib
import json
from collections import defaultdict
from itertools import batched
from typing import TYPE_CHECKING
from uuid import UUID

from mp_crm.core.cache.key import CacheKey
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.presentation.prepared_codec import PreparedPresentation, decode, encode

if TYPE_CHECKING:
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.presentation.layouts import LayoutDocument

_EMPTY: dict[str, object] = {
    "navigation": None,
    "translations": {},
    "catalogs": [],
    "sourceDigest": None,
}
_PART_TTL = 3600


def _part_key(digest: str) -> CacheKey:
    return CacheKey("ui-resource", "sha256", digest)


class PresentationParts:
    def __init__(self) -> None:
        self._owners: dict[
            UUID, tuple[dict[tuple[UUID, str], LayoutDocument], str]
        ] = {}
        self._bytes: dict[str, bytes] = {}
        self._written: dict[str, float] = {}

    def prepare(self, state: PreparedPresentation) -> bytes:
        groups: dict[UUID, dict[tuple[UUID, str], LayoutDocument]] = defaultdict(dict)
        for key, layout in state.layouts.items():
            groups[key[0]][key] = layout
        manifest: dict[str, str] = {}
        parts: dict[str, bytes] = {}
        owners: dict[UUID, tuple[dict[tuple[UUID, str], LayoutDocument], str]] = {}
        for owner, layouts in sorted(groups.items()):
            old = self._owners.get(owner)
            if old is not None and old[0] == layouts:
                digest = old[1]
                raw = self._bytes[digest]
            else:
                raw = encode(PreparedPresentation("", layouts, _EMPTY))
                digest = hashlib.sha256(raw).hexdigest()
            owners[owner] = layouts, digest
            manifest[str(owner)] = digest
            parts[digest] = raw
        for key, value in state.resources.items():
            raw = json.dumps(value, separators=(",", ":"), allow_nan=False).encode()
            digest = hashlib.sha256(raw).hexdigest()
            parts[digest] = raw
            manifest[key] = digest
        self._owners, self._bytes = owners, parts
        self._written = {
            key: when for key, when in self._written.items() if key in parts
        }
        return json.dumps(manifest, sort_keys=True, separators=(",", ":")).encode()

    async def write(self, cache: SharedCache) -> bool:
        now = asyncio.get_running_loop().time()
        for digest, raw in self._bytes.items():
            if now - self._written.get(digest, float("-inf")) < _PART_TTL / 2:
                continue
            if not await cache.put(_part_key(digest), raw, ttl_seconds=_PART_TTL):
                return False
            self._written[digest] = now
        return True

    def missing_dependency(self) -> None:
        self._written.clear()

    def dependencies(self) -> tuple[CacheKey, ...]:
        return tuple(_part_key(digest) for digest in self._bytes)


class PresentationReader:
    def __init__(self) -> None:
        self._layout_parts: dict[str, dict[tuple[UUID, str], LayoutDocument]] = {}
        self._resource_parts: dict[str, object] = {}

    async def restore(
        self, cache: SharedCache, revision: str, raw: bytes
    ) -> PreparedPresentation | None:
        manifest: object = json.loads(raw)
        if not is_string_object(manifest) or not _EMPTY.keys() <= manifest.keys():
            return None
        layouts: dict[tuple[UUID, str], LayoutDocument] = {}
        resources: dict[str, object] = {}
        prior_layouts, prior_resources = self._layout_parts, self._resource_parts
        fetched = await _fetch_parts(
            cache, manifest, prior_layouts.keys() | prior_resources.keys()
        )
        if fetched is None:
            return None
        next_layouts: dict[str, dict[tuple[UUID, str], LayoutDocument]] = {}
        next_resources: dict[str, object] = {}
        for key, value in manifest.items():
            digest = str(value)
            if key in _EMPTY:
                resource = (
                    prior_resources[digest]
                    if digest in prior_resources
                    else json.loads(fetched[digest])
                )
                resources[key] = next_resources[digest] = resource
            else:
                owner = UUID(key)
                group = prior_layouts.get(digest)
                if group is None:
                    group = decode(fetched[digest]).layouts
                if any(k[0] != owner for k in group):
                    return None
                layouts.update(group)
                next_layouts[digest] = group
        validated = decode(encode(PreparedPresentation(revision, {}, resources)))
        self._layout_parts, self._resource_parts = next_layouts, next_resources
        return PreparedPresentation(revision, layouts, validated.resources)


async def _fetch_parts(
    cache: SharedCache, manifest: dict[str, object], known: set[str]
) -> dict[str, bytes] | None:
    pending: set[str] = set()
    for digest in manifest.values():
        if not isinstance(digest, str):
            return None
        if digest not in known:
            pending.add(digest)
    fetched: dict[str, bytes] = {}
    for batch in batched(pending, 16, strict=False):
        parts = await asyncio.gather(
            *(cache.get(_part_key(digest)) for digest in batch)
        )
        for digest, part in zip(batch, parts, strict=True):
            if part is None or hashlib.sha256(part).hexdigest() != digest:
                return None
            fetched[digest] = part
    return fetched
