"""Applied metadata registry persisted in PostgreSQL."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, replace
from dataclasses import field as dataclass_field
from functools import cached_property
from typing import TYPE_CHECKING, cast
from uuid import UUID
from weakref import ReferenceType, ref

from sqlalchemy import Table, delete, event, func, select, update
from sqlalchemy.engine import Connection, Engine
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine, AsyncSession
from sqlalchemy.orm import Session

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.configuration.errors import ConfigurationUnavailableError
from mp_crm.core.execution.profiling import measured
from mp_crm.orm.cache_proof import current_cache_proof
from mp_crm.orm.calculations.locking import CALCULATION_LOCK
from mp_crm.orm.calculations.operation_locks import require_scope
from mp_crm.orm.configuration.catalogs import read_catalogs
from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.records.catalogue_cache import CatalogueCache, freeze_catalogue
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_definition, fail_not_found, not_found_error
from mp_crm.records.models import (
    AppliedPublicationStamp,
    FieldDefinition,
    ObjectDefinition,
)
from mp_crm.records.prepared_codec import decode_prepared, encode_prepared, prepared_key
from mp_crm.records.publication_context import (
    MetadataPublicationChangedError,
    required_metadata_stamp,
)
from mp_crm.records.schema_change import ExpressionRetype
from mp_crm.records.schema_lock import RECORD_SCHEMA_LOCK
from mp_crm.records.storage import (
    fields_table,
    objects_table,
    publication_table,
)

if TYPE_CHECKING:
    from collections.abc import Sequence
    from typing import Literal

    from sqlalchemy.orm import SessionTransaction

    from mp_crm.core.cache.key import CacheKey
    from mp_crm.core.cache.shared import SharedCache
    from mp_crm.options.models import Catalog
    from mp_crm.records.metadata_publication import MetadataPublication
    from mp_crm.relations.graph import RelationGraph


@dataclass(frozen=True)
class _RegistrySnapshot:
    transaction: object
    catalogue: CalculationCatalogue
    generation: object
    tables: QueryTables = dataclass_field(default_factory=QueryTables)

    @cached_property
    def relations(self) -> RelationGraph:
        return self.catalogue.active_relations


@dataclass(frozen=True, slots=True)
class _PublicationPin:
    transaction: object
    stamp: AppliedPublicationStamp


_SNAPSHOT_KEY = "mp_crm_registry_snapshot"
_PUBLICATION_PIN_KEY = "mp_crm_registry_publication_pin"
_GENERATION_KEY = "mp_crm_registry_generation"
_DIRTY_TRANSACTION_KEY = "mp_crm_registry_dirty_transaction"
_SESSION_KEY = "mp_crm_registry_connection_session"


@event.listens_for(Session, "after_begin")
def _bind_registry_session(
    session: Session, transaction: SessionTransaction, connection: Connection
) -> None:
    if transaction.parent is None:
        connection.info[_SESSION_KEY] = ref(session)


@event.listens_for(Session, "after_transaction_end")
def _clear_session_dirty(session: Session, transaction: SessionTransaction) -> None:
    if transaction.parent is None:
        session.info.pop(_DIRTY_TRANSACTION_KEY, None)


@event.listens_for(Engine, "commit")
@event.listens_for(Engine, "rollback")
def _clear_dirty_publication(connection: Connection) -> None:
    # Cancellation/disconnect can invalidate the DBAPI connection before the
    # rollback event. Accessing info would then try to reconnect an unfinished
    # transaction and mask the original failure with PendingRollbackError.
    if connection.closed or connection.invalidated:
        return
    connection.info.pop(_DIRTY_TRANSACTION_KEY, None)
    connection.info.pop(_SESSION_KEY, None)


def _storage_domain(definition: ObjectDefinition) -> tuple[object, ...]:
    """Compare applied identities/storage, excluding derived ACL/UI applicability."""
    return (
        definition.id,
        definition.key,
        definition.persistence,
        definition.indexes,
        {
            field.key: (
                field.id,
                field.type,
                field.value_type,
                field.required,
                field.archived,
                field.computed,
                field.config,
                field.storage,
            )
            for field in definition.fields
        },
    )


class Registry:
    """Read and persist applied immutable metadata identities."""

    def __init__(self) -> None:
        self._catalogues = CatalogueCache()
        self._prepared_enabled = False
        self._shared_cache: SharedCache | None = None
        self._prepared_ttl = 300.0
        self._ready: tuple[AppliedPublicationStamp, CalculationCatalogue] | None = None
        self._warm_task: asyncio.Task[None] | None = None
        self._warming_tasks: set[asyncio.Task[None]] = set()
        self._ready_changed = asyncio.Event()
        self._prepared_bytes: bytes | None = None
        self._publication: MetadataPublication | None = None

    def configure_publication(self, publication: MetadataPublication) -> None:
        """Select Redis publication authority for ordinary session metadata reads."""
        self._publication = publication

    async def operation_publication(
        self, *, wait: bool
    ) -> AppliedPublicationStamp | None:
        """Await ready identity without a session, fence, or unused catalogue copy."""
        publication = self._publication
        if publication is None:
            return None
        return await publication.ready_stamp(wait=wait)

    @staticmethod
    def bind_operation_publication(
        session: AsyncSession, stamp: AppliedPublicationStamp | None
    ) -> None:
        if stamp is None:
            return
        cached = session.info.get(_SNAPSHOT_KEY)
        if isinstance(cached, _RegistrySnapshot) and cached.generation != stamp:
            # A raw ambient transaction can have read metadata before acquiring
            # the execution fence. Its earlier native snapshot cannot override
            # the generation that this operation is about to verify.
            session.info.pop(_SNAPSHOT_KEY, None)
        set_transaction_info(
            session,
            _PUBLICATION_PIN_KEY,
            _PublicationPin(session.sync_session.get_transaction(), stamp),
        )

    async def verify_operation_publication(
        self, stamp: AppliedPublicationStamp | None
    ) -> None:
        publication = self._publication
        if publication is not None and stamp is not None:
            await publication.verify_current(stamp)

    async def _published_catalogue(self, session: AsyncSession) -> CalculationCatalogue:
        publication = self._publication
        if publication is None:
            raise ConfigurationUnavailableError
        required = required_metadata_stamp()
        cached = session.info.get(_SNAPSHOT_KEY)
        transaction = session.sync_session.get_transaction()
        if (
            transaction is not None
            and isinstance(cached, _RegistrySnapshot)
            and cached.transaction is transaction
            and isinstance(cached.generation, AppliedPublicationStamp)
            and (required is None or required == cached.generation)
        ):
            return cached.catalogue
        pin = session.info.get(_PUBLICATION_PIN_KEY)
        if isinstance(pin, _PublicationPin) and pin.transaction is transaction:
            stamp = pin.stamp
            if required is not None and required != stamp:
                raise MetadataPublicationChangedError
            catalogue = await publication.pinned_catalogue(stamp)
        else:
            stamp, catalogue = await publication.catalogue(required)
        if transaction is None:
            # SQLAlchemy's logical transaction does not acquire a DB connection.
            await session.begin()
        set_transaction_info(
            session,
            _SNAPSHOT_KEY,
            _RegistrySnapshot(
                session.sync_session.get_transaction(),
                catalogue,
                stamp,
            ),
        )
        return catalogue

    def configure_metadata_cache(
        self,
        cache: SharedCache | None,
        *,
        ttl_seconds: float = 300,
    ) -> None:
        """Enable publication-owned runtime snapshots, independently of Redis health."""
        self._prepared_enabled = True
        self._shared_cache = cache
        self._prepared_ttl = ttl_seconds

    def start_warm(self, engine: AsyncEngine) -> asyncio.Task[None]:
        """Only startup/publication/recovery coordinators call this entry point."""
        previous = self._warm_task
        self._warm_task = asyncio.create_task(self._queued_warm(engine, previous))
        self._warming_tasks.add(self._warm_task)
        self._warm_task.add_done_callback(self._warming_tasks.discard)
        return self._warm_task

    async def close(self) -> None:
        """Stop all owned workers before the composition root closes its engine."""
        tasks = tuple(self._warming_tasks)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        self._warming_tasks.clear()
        self._warm_task = None
        self._ready = None
        self._prepared_bytes = None

    async def _queued_warm(
        self, engine: AsyncEngine, previous: asyncio.Task[None] | None
    ) -> None:
        if previous is not None and not previous.done():
            await asyncio.gather(asyncio.shield(previous), return_exceptions=True)
        await self._warm(engine)

    async def warm(self, engine: AsyncEngine) -> None:
        await asyncio.shield(self.start_warm(engine))

    @property
    def ready_stamp(self) -> AppliedPublicationStamp | None:
        return None if self._ready is None else self._ready[0]

    async def copy_prepared(
        self, stamp: AppliedPublicationStamp
    ) -> CalculationCatalogue | None:
        """Share the immutable graph of an exact prepared generation."""
        ready = self._ready
        if ready is None or ready[0] != stamp:
            return None
        return ready[1]

    async def republish_prepared(self) -> tuple[CacheKey, bool] | None:
        ready, payload, cache = self._ready, self._prepared_bytes, self._shared_cache
        if ready is None or payload is None or cache is None:
            return None
        key = prepared_key(ready[0])
        return key, await cache.put(key, payload, ttl_seconds=self._prepared_ttl)

    async def _warm(self, engine: AsyncEngine) -> None:
        async with engine.begin() as connection:
            await connection.execute(
                select(func.pg_advisory_xact_lock_shared(CALCULATION_LOCK))
            )
            stamp = await self.publication_stamp(connection, strict=True)
            if stamp is None:
                raise ConfigurationUnavailableError
        if self._ready is not None and self._ready[0] == stamp:
            return
        catalogue = None
        payload = None
        cache = self._shared_cache
        if cache is not None:
            payload = await cache.get(prepared_key(stamp))
            if payload is not None:
                catalogue = await asyncio.to_thread(decode_prepared, stamp, payload)
        if catalogue is None:
            async with engine.begin() as connection:
                await connection.execute(
                    select(func.pg_advisory_xact_lock_shared(CALCULATION_LOCK))
                )
                stamp = await self.publication_stamp(connection, strict=True)
                if stamp is None:
                    raise ConfigurationUnavailableError
                catalogue = await self.catalogue(connection)
            payload = await asyncio.to_thread(encode_prepared, stamp, catalogue)
            if cache is not None:
                await cache.put(
                    prepared_key(stamp), payload, ttl_seconds=self._prepared_ttl
                )
        self._ready = (stamp, await asyncio.to_thread(freeze_catalogue, catalogue))
        self._prepared_bytes = payload
        changed = self._ready_changed
        self._ready_changed = asyncio.Event()
        changed.set()

    async def _prepared_catalogue(
        self, stamp: AppliedPublicationStamp
    ) -> CalculationCatalogue:
        """Wait for an independently scheduled publication; never start recovery."""
        try:
            async with asyncio.timeout(5):
                while True:
                    changed = self._ready_changed
                    ready = self._ready
                    if ready is not None and ready[0] == stamp:
                        return ready[1]
                    await changed.wait()
        except TimeoutError as error:
            raise ConfigurationUnavailableError from error

    async def publication_stamp(
        self,
        session: AsyncSession | AsyncConnection,
        *,
        strict: bool = False,
    ) -> AppliedPublicationStamp | None:
        """Read the scalar proof; missing/invalid markers permit PG fallback."""
        await session.execute(
            select(func.pg_advisory_xact_lock_shared(RECORD_SCHEMA_LOCK))
        )
        if (
            await session.scalar(select(func.to_regclass(publication_table.name)))
            is None
        ):
            return None
        # row_to_json also lets an older/malformed table fail validation without
        # querying nonexistent columns and aborting the caller's transaction.
        rows = (
            (
                await session.execute(
                    select(func.row_to_json(publication_table.table_valued()))
                )
            )
            .scalars()
            .all()
        )
        return self.publication_stamp_from_rows(rows, strict=strict)

    @staticmethod
    def publication_stamp_from_rows(
        rows: Sequence[object], *, strict: bool = False
    ) -> AppliedPublicationStamp | None:
        if not rows:
            return None
        if len(rows) == 1 and isinstance(rows[0], dict):
            row = cast("dict[str, object]", rows[0])
            if set(row) == set(publication_table.c.keys()) and row["singleton"] is True:
                try:
                    return AppliedPublicationStamp(
                        cast("int", row["generation"]),
                        cast("str", row["source_revision"]),
                        cast("str", row["identity_revision"]),
                        cast("Literal[1]", row["format_version"]),
                    )
                except ValueError:
                    pass
        if strict:
            fail_definition(
                "Invalid applied publication marker requires explicit repair"
            )
        return None

    async def _load_one(
        self, session: AsyncSession | AsyncConnection, key: str
    ) -> ObjectDefinition:
        """Load one object and fields from the applied registry."""
        await session.execute(
            select(func.pg_advisory_xact_lock_shared(RECORD_SCHEMA_LOCK))
        )
        row = (
            (
                await session.execute(
                    select(objects_table).where(objects_table.c.key == key)
                )
            )
            .mappings()
            .one_or_none()
        )
        if row is None:
            fail_not_found(f"Object '{key}' is not registered")
        field_rows = (
            await session.execute(
                select(fields_table)
                .where(fields_table.c.object_id == row["id"])
                .order_by(fields_table.c.key)
            )
        ).mappings()
        stored = [dict(item) for item in field_rows]
        catalogs = (
            await read_catalogs(session) if '"catalogId"' in row["snapshot"] else ()
        )
        return self.definition_from_snapshot(
            row["id"], row["snapshot"], stored, option_catalogs=catalogs
        )

    async def get(
        self,
        session: AsyncSession | AsyncConnection,
        key: str,
    ) -> ObjectDefinition:
        definition = (await self.catalogue(session)).objects.get(key)
        if definition is not None:
            return definition
        message = f"Object '{key}' is not registered"
        raise not_found_error(message)

    async def all(
        self, session: AsyncSession | AsyncConnection
    ) -> list[ObjectDefinition]:
        return list((await self.catalogue(session)).definitions)

    async def relations(self, session: AsyncSession) -> RelationGraph:
        await self.catalogue(session)
        snapshot = session.info.get(_SNAPSHOT_KEY)
        if not isinstance(snapshot, _RegistrySnapshot):
            message = "Relation graph requires the current registry snapshot"
            raise TypeError(message)
        return snapshot.relations

    async def table(self, session: AsyncSession, definition: ObjectDefinition) -> Table:
        """Reuse runtime descriptors only within the current applied transaction."""
        require_scope(session, definition.key)
        catalogue = await self.catalogue(session)
        applied = catalogue.objects.get(definition.key)
        if applied is None or (
            applied is not definition
            and _storage_domain(applied) != _storage_domain(definition)
        ):
            fail_definition("Record table definition does not match the applied domain")
        snapshot = session.info.get(_SNAPSHOT_KEY)
        if (
            not isinstance(snapshot, _RegistrySnapshot)
            or snapshot.catalogue is not catalogue
        ):
            raise AssertionError
        return snapshot.tables.record(applied)

    @staticmethod
    def query_tables(session: AsyncSession) -> QueryTables:
        """Use only after resolving the current applied catalogue/table."""
        snapshot = session.info.get(_SNAPSHOT_KEY)
        if (
            not isinstance(snapshot, _RegistrySnapshot)
            or snapshot.transaction is not session.sync_session.get_transaction()
        ):
            message = "Query descriptors require a current registry snapshot"
            raise AssertionError(message)
        return snapshot.tables

    @measured("metadata")
    async def catalogue(
        self, session: AsyncSession | AsyncConnection
    ) -> CalculationCatalogue:
        """Consume prepared runtime metadata; explicit DDL connections own source."""
        if (
            self._publication is not None
            and isinstance(session, AsyncSession)
            and not session.info.get(_DIRTY_TRANSACTION_KEY)
        ):
            return await self._published_catalogue(session)
        connection = (
            await session.connection() if isinstance(session, AsyncSession) else session
        )
        generation = connection.info.get(_GENERATION_KEY)
        if isinstance(session, AsyncSession):
            cached = session.info.get(_SNAPSHOT_KEY)
            if (
                isinstance(cached, _RegistrySnapshot)
                and cached.transaction is session.sync_session.get_transaction()
                and cached.generation is generation
            ):
                return cached.catalogue
        if (
            self._prepared_enabled
            and isinstance(session, AsyncSession)
            and not connection.info.get(_DIRTY_TRANSACTION_KEY)
        ):
            proof = current_cache_proof(session)
            if proof is None:
                raise ConfigurationUnavailableError
            catalogue = await self._prepared_catalogue(proof.metadata_stamp)
            set_transaction_info(
                session,
                _SNAPSHOT_KEY,
                _RegistrySnapshot(
                    session.sync_session.get_transaction(),
                    catalogue,
                    generation,
                ),
            )
            return catalogue
        return await self._load_catalogue(session, connection, generation)

    async def _load_catalogue(
        self,
        session: AsyncSession | AsyncConnection,
        connection: AsyncConnection,
        generation: object,
    ) -> CalculationCatalogue:
        stamp = None
        locked = False
        if isinstance(session, AsyncSession) and not connection.info.get(
            _DIRTY_TRANSACTION_KEY
        ):
            stamp = await self.publication_stamp(session)
            locked = True
            if stamp is not None:
                catalogue = self._catalogues.get(stamp)
                if catalogue is not None:
                    set_transaction_info(
                        session,
                        _SNAPSHOT_KEY,
                        _RegistrySnapshot(
                            session.sync_session.get_transaction(),
                            catalogue,
                            generation,
                        ),
                    )
                    return catalogue
        # One shared schema lock and two bulk reads, not three round trips per
        # object for every authorization/record/calculation lookup.
        if not locked:
            await session.execute(
                select(func.pg_advisory_xact_lock_shared(RECORD_SCHEMA_LOCK))
            )
        rows = (
            (await session.execute(select(objects_table).order_by(objects_table.c.key)))
            .mappings()
            .all()
        )
        fields: dict[UUID, list[dict[str, object]]] = {}
        for field in (
            await session.execute(select(fields_table).order_by(fields_table.c.key))
        ).mappings():
            fields.setdefault(field["object_id"], []).append(dict(field))
        option_catalogs = (
            await read_catalogs(session)
            if any('"catalogId"' in row["snapshot"] for row in rows)
            else ()
        )
        definitions = [
            self.definition_from_snapshot(
                row["id"],
                row["snapshot"],
                fields.get(row["id"], []),
                option_catalogs=option_catalogs,
            )
            for row in rows
        ]
        catalogue = CalculationCatalogue(definitions)
        if stamp is not None:
            self._catalogues.put(stamp, catalogue)
        if isinstance(session, AsyncSession):
            set_transaction_info(
                session,
                _SNAPSHOT_KEY,
                _RegistrySnapshot(
                    session.sync_session.get_transaction(), catalogue, generation
                ),
            )
        return catalogue

    @staticmethod
    def generation(connection: AsyncConnection) -> object | None:
        """Opaque applied-domain identity for another transaction-local snapshot."""
        return connection.info.get(_GENERATION_KEY)

    @staticmethod
    def invalidate(connection: AsyncConnection) -> None:
        """DDL uses the session's connection; invalidate both access paths together."""
        connection.info[_GENERATION_KEY] = object()
        connection.info[_DIRTY_TRANSACTION_KEY] = True
        owner = connection.info.get(_SESSION_KEY)
        if isinstance(owner, ReferenceType):
            session = cast("ReferenceType[Session]", owner)()
            if session is not None:
                session.info[_DIRTY_TRANSACTION_KEY] = True
                session.info.pop(_SNAPSHOT_KEY, None)

    async def save(
        self, session: AsyncSession | AsyncConnection, definition: ObjectDefinition
    ) -> None:
        """Persist a newly applied source snapshot and stable generated IDs."""
        connection = (
            await session.connection() if isinstance(session, AsyncSession) else session
        )
        self.invalidate(connection)
        if isinstance(session, AsyncSession):
            set_transaction_info(
                session, _DIRTY_TRANSACTION_KEY, connection.info[_DIRTY_TRANSACTION_KEY]
            )
            session.info.pop(_SNAPSHOT_KEY, None)
        await session.execute(
            objects_table.insert().values(
                id=definition.id,
                key=definition.key,
                title_field=definition.title_field,
                snapshot=definition.snapshot,
            )
        )
        await session.execute(
            fields_table.insert(),
            [
                {
                    "id": field.id,
                    "object_id": definition.id,
                    "key": field.key,
                    "type": field.type,
                    "required": field.required,
                    "has_default": field.has_default,
                    "default_value": field.default,
                }
                for field in definition.fields
            ],
        )

    @staticmethod
    def definition_from_snapshot(
        object_id: UUID,
        snapshot: str,
        field_rows: list[dict[str, object]],
        *,
        option_catalogs: tuple[Catalog, ...] = (),
    ) -> ObjectDefinition:
        """Reserved reconstruction helper retaining stored IDs if needed by adapters."""
        parsed = parse_definition(json.loads(snapshot), option_catalogs=option_catalogs)
        stored = {str(row["key"]): row for row in field_rows}
        if len(stored) != len(field_rows) or set(stored) != {
            field.key for field in parsed.fields
        }:
            fail_definition("Registry fields disagree with the applied snapshot")
        for field in parsed.fields:
            row = stored[field.key]
            expected = {
                "type": field.type,
                "required": field.required,
                "has_default": field.has_default,
                "default_value": field.default,
            }
            if any(row[name] != value for name, value in expected.items()):
                fail_definition("Registry projection disagrees with source metadata")
        fields = tuple(
            replace(field, id=UUID(str(stored[field.key]["id"])))
            for field in parsed.fields
        )
        return replace(parsed, id=object_id, fields=fields)

    async def revise(
        self,
        connection: AsyncConnection,
        definition: ObjectDefinition,
        additions: tuple[FieldDefinition, ...],
        deletions: tuple[FieldDefinition, ...] = (),
        *,
        expression_retypes: tuple[ExpressionRetype, ...] = (),
    ) -> None:
        """Update the applied projection without replacing entity/field identities."""
        self.invalidate(connection)
        for retype in expression_retypes:
            await connection.execute(
                update(fields_table)
                .where(
                    fields_table.c.id == retype.before.id,
                    fields_table.c.object_id == definition.id,
                )
                .values(key=retype.archive.key)
            )
        new_keys = {field.key for field in additions}
        for field in definition.fields:
            values = {
                "type": field.type,
                "required": field.required,
                "has_default": field.has_default,
                "default_value": field.default,
            }
            if field.key in new_keys:
                statement = fields_table.insert().values(
                    id=field.id,
                    object_id=definition.id,
                    key=field.key,
                    **values,
                )
            else:
                statement = (
                    update(fields_table)
                    .where(
                        fields_table.c.id == field.id,
                        fields_table.c.object_id == definition.id,
                    )
                    .values(**values)
                )
            await connection.execute(statement)
        if deletions:
            await connection.execute(
                delete(fields_table).where(
                    fields_table.c.id.in_([field.id for field in deletions])
                )
            )
        await connection.execute(
            update(objects_table)
            .where(objects_table.c.id == definition.id)
            .values(snapshot=definition.snapshot, title_field=definition.title_field)
        )
