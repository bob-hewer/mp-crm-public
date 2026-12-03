"""Publish static UI resources independently of browser reads."""

from __future__ import annotations

import asyncio
import hashlib
import json
from typing import TYPE_CHECKING

from sqlalchemy import String, literal_column, select

from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.refresh import PreparedRefreshLoop
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.configuration.resource_validation import navigation, translations
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.presentation.prepared_codec import PreparedPresentation
from mp_crm.orm.presentation.resource_cache import PresentationParts, PresentationReader
from mp_crm.orm.presentation.tables import layouts
from mp_crm.presentation.layouts import (
    KINDS,
    WIDGET_LAYOUT_FORMAT_VERSION,
    LayoutDocument,
    default_layout,
    parse_layout,
)
from mp_crm.presentation.widget_migration import migrate_record_layout
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.storage import objects_table

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.orm.cache_revision_observer import RevisionReader
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.records.registry import Registry

POINTER = CacheKey("ui-ready", "resources", "v2")
_LEASE_MS = 500
_PAYLOAD_RENEW_SECONDS = 1.5
_HEX_LENGTH = 64
_DETAIL_KINDS = {"detail", "compact", "create", "mobile_create", "mobile_detail"}


def payload_key(identity: str) -> CacheKey:
    return CacheKey("ui-prepared", "resources", identity)


class PresentationPublicationRuntime:
    def __init__(
        self,
        engine: AsyncEngine,
        registry: Registry,
        cache: SharedCache,
        publication: PublicationStore,
    ) -> None:
        self._engine, self._registry = engine, registry
        self._cache, self._publication = cache, publication
        self._loop = PreparedRefreshLoop(self.refresh)
        self._source: str | None = None
        self._layout_proof: bytes | None = None
        self._parts = PresentationParts()
        self._reader = PresentationReader()
        self._payload: bytes | None = None
        self._prepared: PreparedPresentation | None = None
        self._ready: tuple[bytes, PreparedPresentation] | None = None
        self._revision_reader: RevisionReader | None = None
        self._observed: tuple[int, int] | None = None
        self._published: bytes | None = None
        self._payload_renewed = 0.0
        self._layout_inputs: dict[
            UUID, tuple[str, tuple[LayoutDocument | None, ...]]
        ] = {}

    def configure_revision_reader(self, reader: RevisionReader) -> None:
        self._revision_reader = reader

    async def start(self) -> None:
        await self._loop.start()

    async def close(self) -> None:
        await self._loop.close()
        self._ready = None

    async def changed(self) -> None:
        self._observed = None
        await self._loop.request_refresh()

    async def refresh(self) -> None:
        if self._revision_reader is not None:
            observed = await self._revision_reader()
            if (
                observed["metadata"],
                observed["ui"],
            ) == self._observed and await self._renew():
                return
        async with self._engine.begin() as connection:
            await lock_calculations(connection, shared=True)
            revisions = (
                await read_revisions(connection)
                if self._revision_reader is not None
                else None
            )
            durable = (
                (revisions["metadata"], revisions["ui"])
                if revisions is not None
                else None
            )
            source, layout_proof = (
                (self._source, self._layout_proof)
                if durable is not None and durable == self._observed
                else await self._proof(connection)
            )
            if source is None:
                raise ConfigurationUnavailableError
            if source != self._source or self._payload is None:
                state = await self._prepare(connection, source, layout_proof)
                self._layout_proof = layout_proof
                self._payload, self._prepared, self._source = (
                    self._parts.prepare(state),
                    state,
                    source,
                )
            state, payload = self._prepared, self._payload
            if state is None:
                raise ConfigurationUnavailableError
            pointer = f"{source}:{hashlib.sha256(payload).hexdigest()}".encode()
            key = payload_key(pointer.decode())
            expected = await self._publication.read(POINTER)
            if (
                await self._parts.write(self._cache)
                and await self._cache.put(key, payload, ttl_seconds=5)
                and await self._publication.publish(
                    POINTER,
                    expected,
                    pointer,
                    (key, *self._parts.dependencies()),
                    ttl_ms=_LEASE_MS,
                )
            ):
                self._ready = (pointer, state)
                self._published, self._observed = pointer, durable
                self._payload_renewed = asyncio.get_running_loop().time()

            else:
                self._parts.missing_dependency()

    async def _renew(self) -> bool:
        pointer, payload = self._published, self._payload
        if pointer is None or payload is None:
            return False
        key = payload_key(pointer.decode())
        now = asyncio.get_running_loop().time()
        if now - self._payload_renewed >= _PAYLOAD_RENEW_SECONDS:
            if not await self._cache.put(key, payload, ttl_seconds=5):
                return False
            self._payload_renewed = now
        if not await self._parts.write(self._cache):
            return False
        renewed = await self._publication.publish(
            POINTER,
            pointer,
            pointer,
            (key, *self._parts.dependencies()),
            ttl_ms=_LEASE_MS,
        )

        if not renewed:
            self._parts.missing_dependency()
        return renewed

    async def _proof(self, connection: AsyncConnection) -> tuple[str, bytes]:
        layout_rows = (
            await connection.execute(
                select(
                    layouts.c.object_id,
                    layouts.c.kind,
                    literal_column("mp_layout_document.xmin::text", String()),
                ).order_by(layouts.c.object_id, layouts.c.kind)
            )
        ).all()
        resource_rows = (
            await connection.execute(
                select(
                    resources.c.singleton,
                    resources.c.source_digest,
                    literal_column("mp_configuration_resource.xmin::text", String()),
                )
            )
        ).all()
        stamp = await self._registry.publication_stamp(connection)
        layout_hash = hashlib.sha256(
            json.dumps(
                [str(stamp), [[str(value) for value in row] for row in layout_rows]]
            ).encode()
        ).digest()
        proof = hashlib.sha256(layout_hash)
        proof.update(
            json.dumps(
                [[str(value) for value in row] for row in resource_rows]
            ).encode()
        )
        return proof.hexdigest(), layout_hash

    async def _prepare(
        self, connection: AsyncConnection, revision: str, layout_proof: bytes | None
    ) -> PreparedPresentation:
        definitions = await self._registry.all(connection)
        if self._prepared is not None and layout_proof == self._layout_proof:
            prepared = self._prepared.layouts
        else:
            prepared = await self._prepare_layouts(connection, definitions)
        row = (
            (
                await connection.execute(
                    select(resources).where(resources.c.singleton == 1)
                )
            )
            .mappings()
            .one()
        )
        return PreparedPresentation(
            revision,
            prepared,
            {
                "navigation": navigation(
                    json.loads(row["navigation_json"]),
                    {item.key for item in definitions},
                    installed=True,
                ),
                "translations": translations(
                    json.loads(row["translations_json"]),
                    {
                        item.key: {field.key for field in readable_fields(item)}
                        for item in definitions
                    },
                ),
                "sourceDigest": row["source_digest"],
                "catalogs": json.loads(row["catalogs_json"]),
            },
        )

    async def _prepare_layouts(
        self, connection: AsyncConnection, definitions: list[ObjectDefinition]
    ) -> dict[tuple[UUID, str], LayoutDocument]:
        rows = (
            await connection.execute(
                select(
                    layouts.c.object_id,
                    layouts.c.kind,
                    layouts.c.source_json,
                    objects_table.c.key,
                ).join(objects_table, objects_table.c.id == layouts.c.object_id)
            )
        ).all()
        stored = {
            (row.object_id, row.kind): LayoutDocument(
                row.key, row.kind, row.source_json
            )
            for row in rows
        }
        prepared: dict[tuple[UUID, str], LayoutDocument] = {}
        inputs: dict[UUID, tuple[str, tuple[LayoutDocument | None, ...]]] = {}
        for definition in definitions:
            fingerprint = (
                definition.snapshot,
                tuple(stored.get((definition.id, kind)) for kind in sorted(KINDS)),
            )
            inputs[definition.id] = fingerprint
            if (
                self._prepared is not None
                and self._layout_inputs.get(definition.id) == fingerprint
            ):
                for kind in KINDS:
                    prepared[definition.id, kind] = self._prepared.layouts[
                        definition.id, kind
                    ]
                continue
            detail = stored.get((definition.id, "detail")) or default_layout(
                definition, "detail"
            )
            sources = (
                []
                if detail.payload().get("formatVersion") == WIDGET_LAYOUT_FORMAT_VERSION
                else [
                    stored[(definition.id, kind)]
                    for kind in (
                        "create",
                        "detail",
                        "compact",
                        "mobile_create",
                        "mobile_detail",
                    )
                    if (definition.id, kind) in stored
                ]
            )
            migrated = migrate_record_layout(detail, sources, definition)
            for kind in KINDS:
                document = stored.get((definition.id, kind))
                prepared[definition.id, kind] = (
                    migrated
                    if kind in _DETAIL_KINDS
                    else default_layout(definition, kind)
                    if document is None
                    else parse_layout(document.payload(), definition)
                )
        self._layout_inputs = inputs
        return prepared

    async def current(self) -> PreparedPresentation:
        try:
            async with asyncio.timeout(5):
                while True:
                    pointer = await self._publication.read(POINTER)
                    if pointer is not None:
                        if self._ready is not None and self._ready[0] == pointer:
                            return self._ready[1]
                        restored = await self._restore(pointer)
                        if restored is not None:
                            self._ready = (pointer, restored)
                            return restored
                    await asyncio.sleep(0.025)
        except TimeoutError:
            raise ConfigurationUnavailableError from None

    async def _restore(self, pointer: bytes) -> PreparedPresentation | None:
        try:
            identity = pointer.decode("ascii")
            revision, digest = identity.split(":")
            if len(revision) != _HEX_LENGTH or len(digest) != _HEX_LENGTH:
                return None
            payload = await self._cache.get(payload_key(identity))
            if payload is None or hashlib.sha256(payload).hexdigest() != digest:
                return None
            state = await self._reader.restore(self._cache, revision, payload)
            if state is None or state.revision != revision:
                return None
        except (ValueError, TypeError, KeyError, UnicodeError, RecursionError):
            return None
        return state
