"""Independent workflow publication and read-only Redis readiness consumption."""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
from typing import TYPE_CHECKING

from sqlalchemy import String, literal_column, select

from mp_crm.core.cache.key import CacheKey
from mp_crm.core.cache.refresh import PreparedRefreshLoop
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.execution.cache_revisions import read_revisions
from mp_crm.orm.workflows.prepared import PreparedWorkflowCatalogue
from mp_crm.orm.workflows.prepared_codec import decode, encode
from mp_crm.orm.workflows.tables import actions, versions, workflows

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

    from mp_crm.core.cache.publication import PublicationStore
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.orm.cache_revision_observer import RevisionReader

# The prepared wire snapshot now includes typed form structures and action previews.
POINTER = CacheKey("workflow-ready", "catalogue", "v5")
_LEASE_MS = 500
_PAYLOAD_TTL_SECONDS = 5
_HEX_LENGTH = 64


def payload_key(identity: str) -> CacheKey:
    return CacheKey("workflow-prepared", "catalogue", identity)


class WorkflowPublicationRuntime:
    def __init__(
        self, engine: AsyncEngine, cache: SharedCache, publication: PublicationStore
    ) -> None:
        self._engine = engine
        self._cache = cache
        self._publication = publication
        self._loop = PreparedRefreshLoop(self.refresh)
        self._source: str | None = None
        self._payload: bytes | None = None
        self._prepared: PreparedWorkflowCatalogue | None = None
        self._ready: tuple[bytes, PreparedWorkflowCatalogue] | None = None
        self._revision_reader: RevisionReader | None = None
        self._observed: int | None = None
        self._published: bytes | None = None
        self._renew_after = 0.0

    def configure_revision_reader(self, reader: RevisionReader) -> None:
        self._revision_reader = reader

    async def start(self) -> None:
        await self._loop.start()

    async def close(self) -> None:
        await self._loop.close()
        self._ready = None

    async def changed(self) -> None:
        """After-commit mutation callback; never called by consumers."""
        self._observed = None
        await self._loop.request_refresh()

    async def refresh(self) -> None:
        if self._revision_reader is not None:
            observed = (await self._revision_reader())["workflow"]
            if observed == self._observed and await self._renew():
                return
        async with self._engine.begin() as connection:
            await lock_calculations(connection, shared=True)
            durable = (
                (await read_revisions(connection))["workflow"]
                if self._revision_reader is not None
                else None
            )
            source = (
                self._source
                if durable is not None and durable == self._observed
                else await self._source_revision(connection)
            )
            if source is None:
                raise ConfigurationUnavailableError
            if source != self._source or self._payload is None:
                catalogue = PreparedWorkflowCatalogue()
                candidate = await catalogue.prepare(connection)
                catalogue.install(candidate)
                payload = encode(catalogue)
                self._source, self._payload, self._prepared = source, payload, catalogue
            payload, catalogue = self._payload, self._prepared
            if catalogue is None:
                raise ConfigurationUnavailableError
            digest = hashlib.sha256(payload).hexdigest()
            pointer = f"{source}:{digest}".encode()
            key = payload_key(pointer.decode())
            expected = await self._publication.read(POINTER)
            if await self._put_payload(
                key, payload
            ) and await self._publication.publish(
                POINTER, expected, pointer, (key,), ttl_ms=_LEASE_MS
            ):
                self._ready = (pointer, catalogue)
                self._published, self._observed = pointer, durable

    async def _renew(self) -> bool:
        pointer, payload = self._published, self._payload
        if pointer is None or payload is None:
            return False
        key = payload_key(pointer.decode())
        if time.monotonic() >= self._renew_after and not await self._put_payload(
            key, payload
        ):
            return False
        return await self._publication.publish(
            POINTER, pointer, pointer, (key,), ttl_ms=_LEASE_MS
        )

    async def _put_payload(self, key: CacheKey, payload: bytes) -> bool:
        if not await self._cache.put(key, payload, ttl_seconds=_PAYLOAD_TTL_SECONDS):
            return False
        self._renew_after = time.monotonic() + _PAYLOAD_TTL_SECONDS / 2
        return True

    @staticmethod
    async def _source_revision(connection: AsyncConnection) -> str:
        rows = (
            await connection.execute(
                select(
                    versions.c.id,
                    versions.c.workflow_id,
                    versions.c.checksum,
                    workflows.c.active,
                    workflows.c.activation_generation,
                    literal_column("mp_workflow_version.xmin::text", String()),
                )
                .join(workflows, workflows.c.published_version_id == versions.c.id)
                .order_by(workflows.c.id)
            )
        ).all()
        action_rows = (
            await connection.execute(
                select(
                    actions.c.id,
                    actions.c.revision,
                    literal_column("mp_workflow_action.xmin::text", String()),
                ).order_by(actions.c.id)
            )
        ).all()
        return hashlib.sha256(
            json.dumps(
                {
                    "versions": [[str(value) for value in row] for row in rows],
                    "actions": [[str(value) for value in row] for row in action_rows],
                }
            ).encode()
        ).hexdigest()

    async def current(self) -> PreparedWorkflowCatalogue:
        """Wait only: no source SQL, validation, compilation, fill or refresh."""
        try:
            async with asyncio.timeout(5):
                while True:
                    pointer = await self._publication.read(POINTER)
                    if pointer is not None:
                        ready = self._ready
                        if ready is not None and ready[0] == pointer:
                            return ready[1]
                        restored = await self._restore(pointer)
                        if restored is not None:
                            self._ready = (pointer, restored)
                            return restored
                    await asyncio.sleep(0.025)
        except TimeoutError:
            raise ConfigurationUnavailableError from None

    async def _restore(self, pointer: bytes) -> PreparedWorkflowCatalogue | None:
        try:
            identity = pointer.decode("ascii")
            source, digest = identity.split(":")
            if len(source) != _HEX_LENGTH or len(digest) != _HEX_LENGTH:
                return None
            payload = await self._cache.get(payload_key(identity))
            if payload is None or hashlib.sha256(payload).hexdigest() != digest:
                return None
            catalogue = decode(payload)
        except (ValueError, TypeError, RecursionError, UnicodeError):
            return None
        return catalogue
