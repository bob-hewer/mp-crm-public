"""Transactional release upgrades through the existing subsystem schema owners."""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import (
    Column,
    Connection,
    MetaData,
    String,
    Table,
    func,
    inspect,
    select,
)

if TYPE_CHECKING:
    from collections.abc import Sequence

    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

    from mp_crm.core.configuration.i_source_archive import ISourceArchive
    from mp_crm.orm.factory_schema import FactorySchemaResult
    from mp_crm.orm.identity.schema import IdentitySchema
    from mp_crm.records.registry import Registry

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.product_version import product_version, version_parts
from mp_crm.orm.access.schema import AccessSchema
from mp_crm.orm.auth.schema import AuthenticationSchema
from mp_crm.orm.calculations.locking import lock_calculations
from mp_crm.orm.configuration.schema import ConfigurationSchema
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.deployment_state import (
    DeploymentState,
    activate_deployment,
    active_deployment,
    canonical_service_definition,
    owner_service_contract,
    record_deployment,
    release_contract,
    verify_service_compatibility,
)
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.factory_schema import read_factory_digest
from mp_crm.orm.identity.initial_setup import install_initial_setup
from mp_crm.orm.identity.tables import SCHEMA_LOCK
from mp_crm.orm.presentation.schema import PresentationSchema
from mp_crm.orm.record_storage_compatibility import compatible_record_storage_changes
from mp_crm.orm.workflows.schema import WorkflowSchema
from mp_crm.records.schema_lock import RECORD_SCHEMA_LOCK
from mp_crm.records.storage import record_table

RELEASES = Table(
    "mp_deployment_release",
    MetaData(),
    Column("version", String(40), primary_key=True),
)


@dataclass(frozen=True)
class MigrationPlan:
    mode: str
    installed_versions: tuple[str, ...]
    target_version: str
    created_tables: tuple[str, ...]
    changed_tables: tuple[str, ...]
    removed_tables: tuple[str, ...]
    factory: FactorySchemaResult


@dataclass(frozen=True)
class RollbackPlan:
    mode: str
    compatible: bool
    active_version: str
    target_version: str
    factory: FactorySchemaResult
    preserves_data: bool = True


def storage_contract(connection: Connection) -> dict[str, str]:
    """Physical table contracts, including constraints and indexes, without data."""
    inspector = inspect(connection)
    result: dict[str, str] = {}
    for name in sorted(inspector.get_table_names()):
        columns = [
            (
                column["name"],
                str(column["type"]),
                column["nullable"],
                column.get("default"),
            )
            for column in inspector.get_columns(name)
        ]
        result[name] = canonical_service_definition(
            repr(
                (
                    columns,
                    inspector.get_pk_constraint(name),
                    inspector.get_foreign_keys(name),
                    inspector.get_unique_constraints(name),
                    inspector.get_check_constraints(name),
                    inspector.get_indexes(name),
                )
            )
        )
    return result


class DeploymentSchema:
    def __init__(
        self, engine: AsyncEngine, identity: IdentitySchema, registry: Registry
    ) -> None:
        self._engine = engine
        self._identity = identity
        self._registry = registry

    async def migrate(
        self,
        version: str,
        *,
        refresh_local_factory: bool = False,
        metadata_sources: ISourceArchive | None = None,
    ) -> bool:
        version = product_version(version)
        async with self._engine.begin() as connection:
            return await self.migrate_on(
                connection,
                version,
                refresh_local_factory=refresh_local_factory,
                metadata_sources=metadata_sources,
            )

    async def migrate_on(
        self,
        connection: AsyncConnection,
        version: str,
        *,
        refresh_local_factory: bool = False,
        metadata_sources: ISourceArchive | None = None,
        setup_fresh: bool | None = None,
    ) -> bool:
        migrated, _factory = await self._migrate(
            connection,
            product_version(version),
            refresh_local_factory=refresh_local_factory,
            metadata_sources=metadata_sources,
            setup_fresh=setup_fresh,
        )
        return migrated

    async def plan(
        self, version: str, *, refresh_local_factory: bool = False
    ) -> MigrationPlan:
        """Execute the actual owner migrations, inspect their diff, then roll back."""
        version = product_version(version)
        async with self._engine.connect() as connection:
            transaction = await connection.begin()
            try:
                await self.lock_schema(connection)
                before = await connection.run_sync(storage_contract)
                installed = await self._installed(connection, set(before))
                _migrated, factory = await self._migrate(
                    connection, version, refresh_local_factory=refresh_local_factory
                )
                after = await connection.run_sync(storage_contract)
                return MigrationPlan(
                    mode=(
                        "clean-install"
                        if not before
                        else "reinstall"
                        if version in installed
                        else "upgrade"
                    ),
                    installed_versions=tuple(installed),
                    target_version=version,
                    created_tables=tuple(sorted(after.keys() - before.keys())),
                    changed_tables=tuple(
                        name
                        for name in sorted(before.keys() & after.keys())
                        if before[name] != after[name]
                    ),
                    removed_tables=tuple(sorted(before.keys() - after.keys())),
                    factory=factory,
                )
            finally:
                await transaction.rollback()

    async def rollback(self, version: str, *, plan: bool = False) -> RollbackPlan:
        """Reconcile an installed factory view without reversing data writes."""
        version = product_version(version)
        target = version_parts(version)
        async with self._engine.connect() as connection:
            transaction = await connection.begin()
            try:
                await self.lock_schema(connection)
                active = await active_deployment(connection)
                if active is None:
                    message = "No active deployment contract to roll back"
                    raise IdentitySchemaError(message)
                if target > version_parts(active.version):
                    message = "Rollback target is newer; use upgrade"
                    raise IdentitySchemaError(message)
                await self._verify_active_receipt(connection, active)
                expected = await release_contract(connection, version)
                if expected.factory_digest != self._identity.factory_schema_digest():
                    message = (
                        "Target image does not match its installed factory contract"
                    )
                    raise IdentitySchemaError(message)
                before = await connection.run_sync(storage_contract)
                verify_service_compatibility(expected, before)
                await self._identity.verify(connection)
                factory = await self._identity.reconcile_factory_schema(
                    connection, rollback=True
                )
                after = await connection.run_sync(storage_contract)
                verify_service_compatibility(expected, after)
                await activate_deployment(connection, version, factory.target_digest)
                result = RollbackPlan(
                    mode="rollback",
                    compatible=True,
                    active_version=active.version,
                    target_version=version,
                    factory=factory,
                )
                if not plan:
                    await transaction.commit()
                return result
            finally:
                if transaction.is_active:
                    await transaction.rollback()

    @staticmethod
    async def lock_schema(connection: AsyncConnection) -> None:
        await lock_calculations(connection)
        await connection.execute(select(func.pg_advisory_xact_lock(SCHEMA_LOCK)))
        await connection.execute(select(func.pg_advisory_xact_lock(RECORD_SCHEMA_LOCK)))

    @staticmethod
    async def _installed(connection: AsyncConnection, names: set[str]) -> Sequence[str]:
        if RELEASES.name not in names:
            return ()
        return tuple((await connection.execute(select(RELEASES.c.version))).scalars())

    @staticmethod
    async def _verify_active_receipt(
        connection: AsyncConnection, active: DeploymentState
    ) -> None:
        expected = await release_contract(connection, active.version)
        if (
            expected.factory_digest != active.factory_digest
            or await read_factory_digest(connection) != active.factory_digest
        ):
            message = "Active release contract disagrees with installed factory schema"
            raise IdentitySchemaError(message)

    async def _migrate(
        self,
        connection: AsyncConnection,
        version: str,
        *,
        refresh_local_factory: bool = False,
        metadata_sources: ISourceArchive | None = None,
        setup_fresh: bool | None = None,
    ) -> tuple[bool, FactorySchemaResult]:
        target = version_parts(version)
        await self.lock_schema(connection)
        names = set(
            await connection.run_sync(lambda sync: inspect(sync).get_table_names())
        )
        installed = await self._installed(connection, names)
        active = await active_deployment(connection)
        if installed and active is None:
            message = "Existing database has no supported MP CRM deployment contract"
            raise IdentitySchemaError(message)
        previous = (
            await release_contract(connection, version)
            if active is not None and version in installed
            else None
        )
        if active is not None:
            await self._verify_active_receipt(connection, active)
        if (active is not None and version_parts(active.version) > target) or (
            active is None and any(version_parts(item) > target for item in installed)
        ):
            message = "Database belongs to a newer release; restore its matching backup"
            raise IdentitySchemaError(message)
        if metadata_sources is not None:
            committed = None
            if resources.name in names:
                committed = await connection.scalar(
                    select(resources.c.source_digest).where(resources.c.singleton == 1)
                )
            await metadata_sources.recover_pending(committed)
        if not names:
            await self._identity.install(connection)
        else:
            # Current Registry reads require newly added registry columns. Bring
            # storage forward before loading User for credential verification.
            # Any later verification failure rolls this transaction back too.
            await self._identity.upgrade_registry_storage(connection)
            await self._identity.verify(connection)
            # Owners migrate known revisions without overwriting user resources.
            await ConfigurationSchema.install(connection)
            user = await self._registry.get(connection, "User")
            await AuthenticationSchema.install(connection, record_table(user))
            await AccessSchema.install(connection, self._registry)
            await PresentationSchema.install(connection)
        factory = await self._identity.reconcile_factory_schema(connection)
        if setup_fresh is not None:
            await install_initial_setup(connection, fresh=setup_fresh)
        await connection.run_sync(RELEASES.metadata.create_all)
        if version not in installed:
            await connection.execute(RELEASES.insert().values(version=version))
        physical = await connection.run_sync(storage_contract)
        await record_deployment(
            connection,
            version,
            factory.target_digest,
            owner_service_contract(physical),
            immutable=True,
            refresh_local_factory=(
                refresh_local_factory
                and active is not None
                and active.version == version
            ),
            compatible_service_changes=(
                (
                    *ExecutionSchema.compatible_service_changes(
                        previous.service_contract, owner_service_contract(physical)
                    ),
                    *WorkflowSchema.compatible_service_changes(
                        previous.service_contract, owner_service_contract(physical)
                    ),
                    *compatible_record_storage_changes(
                        previous.service_contract, owner_service_contract(physical)
                    ),
                )
                if previous is not None
                else ()
            ),
        )
        return version not in installed, factory
