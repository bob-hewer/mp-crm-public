"""Install-owned release admission for the single-owner Compose deployment."""

from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager, contextmanager
from importlib.metadata import version
from typing import TYPE_CHECKING, Literal, Never
from uuid import UUID, uuid4

from pydantic import BaseModel, ConfigDict, ValidationError
from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    MetaData,
    String,
    Table,
    func,
    select,
    text,
    update,
)
from sqlalchemy.schema import CreateSchema
from sqlalchemy.types import Uuid

from mp_crm.bootstrap.system_resources import system_catalogue
from mp_crm.core.config import Settings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.execution.context import ensure_context
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.core.product_version import product_version, version_parts
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.orm.configuration.tables import resources
from mp_crm.orm.database import Database
from mp_crm.orm.deployment import DeploymentSchema, storage_contract
from mp_crm.orm.deployment_runtime import verify_deployment_runtime
from mp_crm.orm.deployment_state import (
    CONTRACTS,
    activate_deployment,
    active_deployment,
    release_contract,
    verify_service_compatibility,
)
from mp_crm.orm.execution.runtime_admission import (
    ADMISSION_KEY,
    FENCE_KEY,
    PRESENCE_KEY,
)
from mp_crm.orm.factory_schema import factory_digest, read_factory_digest
from mp_crm.orm.identity.schema import IdentitySchema
from mp_crm.records.registry import Registry
from mp_crm.resources.source_repair import ordinary_directory

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Generator
    from pathlib import Path

    from dishka import AsyncContainer
    from sqlalchemy.ext.asyncio import AsyncConnection

_LOCK = 0x4D5043524D444550
_CONTROL_SCHEMA = "mp_crm_deployment"
_LEGACY_RELEASES = frozenset({"0.1.0-alpha.1", "0.1.0-alpha.2"})
_LEGACY_TARGETS = frozenset({"0.1.0-alpha.2", "0.1.0-alpha.3"})
_DEVELOPMENT_FORWARD = ("0.1.0-alpha.2", "0.1.0-alpha.3")
_MANAGED_FLOOR = "0.1.0-alpha.3"
_OPERATION = Table(
    "operation",
    MetaData(schema=_CONTROL_SCHEMA),
    Column("singleton", Boolean, primary_key=True),
    Column("identity", Uuid, nullable=False),
    Column("source", String(40)),
    Column("target", String(40), nullable=False),
    Column("factory", String(64), nullable=False),
    Column("adopts_legacy", Boolean, nullable=False),
    Column("reuses_receipt", Boolean, nullable=False),
    Column("phase", String(20), nullable=False),
    CheckConstraint("singleton", name="ck_deployment_operation_singleton"),
    CheckConstraint(
        "phase IN ('prepared', 'schema_committed', 'ready')",
        name="ck_deployment_operation_phase",
    ),
)


class _Operation(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True)

    identity: UUID
    source: str | None
    target: str
    factory: str
    adopts_legacy: bool
    reuses_receipt: bool
    phase: Literal["prepared", "schema_committed", "ready"]


def managed_deployment() -> bool:
    return os.environ.get("MP_CRM_SINGLE_DATABASE_OWNER") == "1"


def _configuration_root(settings: Settings) -> Path:
    root = settings.configuration_source_root
    if root is None:
        message = "Managed deployment requires the shared configuration volume"
        raise IdentitySchemaError(message)
    return ordinary_directory(root)


@contextmanager
def _volume_descriptor(root: Path) -> Generator[int]:
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        yield fd
    finally:
        os.close(fd)


def _lock_volume(descriptor: int, *, exclusive: bool) -> None:
    # Managed deployment uses a POSIX local volume shared directly by Compose.
    from fcntl import LOCK_EX, LOCK_NB, LOCK_SH, flock  # noqa: PLC0415

    flock(descriptor, (LOCK_EX if exclusive else LOCK_SH) | LOCK_NB)


@asynccontextmanager
async def volume_lease(root: Path, *, exclusive: bool) -> AsyncGenerator[None]:
    with _volume_descriptor(root) as descriptor:
        try:
            async with asyncio.timeout(90):
                while True:
                    try:
                        _lock_volume(descriptor, exclusive=exclusive)
                    except BlockingIOError:
                        if not exclusive:
                            message = "Deployment is stopping writers or changing data"
                            raise IdentitySchemaError(message) from None
                        await asyncio.sleep(0.1)
                    else:
                        break
        except TimeoutError:
            message = (
                "Deployment could not confirm that all application writers stopped"
            )
            raise IdentitySchemaError(message) from None
        yield


@contextmanager
def runtime_process_lease(settings: Settings) -> Generator[None]:
    """Keep the shared lease until the CLI's event loop and executors have exited."""
    if not managed_deployment():
        yield
        return
    with _volume_descriptor(_configuration_root(settings)) as descriptor:
        try:
            _lock_volume(descriptor, exclusive=False)
        except BlockingIOError:
            message = "Deployment is stopping writers or changing data"
            raise IdentitySchemaError(message) from None
        yield


async def _read_operation(connection: AsyncConnection) -> _Operation | None:
    schema_exists = await connection.scalar(
        select(func.to_regnamespace(_CONTROL_SCHEMA))
    )
    if schema_exists is None:
        return None
    rows = (await connection.execute(select(_OPERATION))).mappings().all()
    if len(rows) != 1 or rows[0]["singleton"] is not True:
        message = "Invalid deployment operation record"
        raise IdentitySchemaError(message)
    try:
        return _Operation.model_validate(
            {key: value for key, value in rows[0].items() if key != "singleton"}
        )
    except ValidationError:
        message = "Invalid deployment operation record"
        raise IdentitySchemaError(message) from None


async def completed_operation(connection: AsyncConnection, release: str) -> UUID:
    operation = await _read_operation(connection)
    if (
        operation is None
        or operation.phase != "ready"
        or (operation.target, operation.factory) != (release, _factory())
    ):
        message = "Installation of the selected deployment has not completed"
        raise IdentitySchemaError(message)
    return operation.identity


async def operation_ready(connection: AsyncConnection, identity: UUID) -> bool:
    return (
        await connection.scalar(
            select(_OPERATION.c.singleton).where(
                _OPERATION.c.identity == identity, _OPERATION.c.phase == "ready"
            )
        )
        is True
    )


def _factory() -> str:
    return factory_digest(system_catalogue().definitions())


@asynccontextmanager
async def admitted_runtime(container: AsyncContainer) -> AsyncGenerator[UUID | None]:
    """Validate managed admission before any HTTP, worker or administrative work."""
    if not managed_deployment():
        yield None
        return

    database = await container.get(Database)
    settings = await container.get(Settings)
    release = product_version(version("mp-crm-server"))
    async with volume_lease(_configuration_root(settings), exclusive=False):
        async with database.engine.connect() as connection:
            operation = await completed_operation(connection, release)
            await verify_deployment_runtime(connection, release, _factory())
        yield operation


async def _verify_owner(connection: AsyncConnection) -> None:
    valid = await connection.scalar(
        text("""
        SELECT d.datdba = r.oid AND r.rolcanlogin AND NOT (
            r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
            OR r.rolbypassrls
        )
        FROM pg_database d JOIN pg_roles r ON r.rolname=current_user
        WHERE d.datname=current_database()
    """)
    )
    if valid is not True:
        message = (
            "Use an ordinary PostgreSQL login that owns the dedicated CRM database"
        )
        raise IdentitySchemaError(message)


async def _empty_schema(connection: AsyncConnection) -> bool:
    return (
        await connection.scalar(
            text("""
        SELECT NOT EXISTS (
            SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace
        ) AND NOT EXISTS (
            SELECT 1 FROM pg_proc p
            WHERE p.pronamespace=current_schema()::regnamespace
            AND NOT EXISTS (
                SELECT 1 FROM pg_depend d WHERE d.classid='pg_proc'::regclass
                AND d.objid=p.oid AND d.deptype='e'
            )
        )
    """)
        )
        is True
    )


async def _source_version(connection: AsyncConnection) -> str | None:
    active = await active_deployment(connection)
    if active is None:
        if not await _empty_schema(connection):
            message = "Existing database lacks a supported CRM deployment receipt"
            raise IdentitySchemaError(message)
        return None
    receipt = await release_contract(connection, active.version)
    if (
        receipt.factory_digest != active.factory_digest
        or await read_factory_digest(connection) != active.factory_digest
    ):
        message = "Installed deployment and factory receipts disagree"
        raise IdentitySchemaError(message)
    return active.version


def _unsupported_path(source: str, target: str) -> Never:
    if version_parts(source) > version_parts(target):
        message = (
            f"No supported rollback package from {source} to {target}. "
            f"The deployment protocol starts at {_MANAGED_FLOOR}."
        )
    elif source == target:
        message = "Selected image differs from the factory receipt for the same release"
    else:
        message = f"No supported deployment package from {source} to {target}"
    raise IdentitySchemaError(message)


async def _fence_legacy_runtime(connection: AsyncConnection) -> None:
    # Legacy admission ran after writable startup. This check also refuses to
    # adopt a running legacy installation if its required stop was missed.
    namespace = await connection.scalar(
        text("SELECT current_schema()::regnamespace::oid")
    )
    if not isinstance(namespace, int):
        message = "Cannot identify the legacy CRM schema"
        raise IdentitySchemaError(message)
    namespace = namespace if namespace < 1 << 31 else namespace - (1 << 32)
    for key in (ADMISSION_KEY, PRESENCE_KEY, FENCE_KEY):
        if (
            await connection.scalar(select(func.pg_try_advisory_lock(namespace, key)))
            is not True
        ):
            message = (
                "Stop all legacy CRM application services before adopting this database"
            )
            raise IdentitySchemaError(message)


async def _start_managed_deployment(
    connection: AsyncConnection, source: str | None, target: str, *, local_refresh: bool
) -> None:
    if source is not None:
        if not local_refresh:
            message = "This legacy database requires the development ownership handoff"
            raise IdentitySchemaError(message)
        if (
            source not in _LEGACY_RELEASES
            or target not in _LEGACY_TARGETS
            or version_parts(source) > version_parts(target)
        ):
            _unsupported_path(source, target)
        await _fence_legacy_runtime(connection)
    await connection.execute(CreateSchema(_CONTROL_SCHEMA))
    await connection.run_sync(_OPERATION.metadata.create_all)


async def _verify_registered_switch(
    connection: AsyncConnection, source: str, target: str, factory: str
) -> None:
    if source == target or any(
        version_parts(release) < version_parts(_MANAGED_FLOOR)
        for release in (source, target)
    ):
        _unsupported_path(source, target)
    if (
        await connection.scalar(
            select(CONTRACTS.c.version).where(CONTRACTS.c.version == target)
        )
        is None
    ):
        _unsupported_path(source, target)
    active, selected = (
        await release_contract(connection, source),
        await release_contract(connection, target),
    )
    if (
        active.service_contract != selected.service_contract
        or active.factory_digest != factory
        or selected.factory_digest != factory
    ):
        _unsupported_path(source, target)
    await verify_deployment_runtime(connection, source, factory)
    verify_service_compatibility(selected, await connection.run_sync(storage_contract))


async def _reserve_operation(
    connection: AsyncConnection,
    target: str,
    factory: str,
    *,
    local_refresh: bool,
) -> _Operation:
    previous = await _read_operation(connection)
    source = await _source_version(connection)
    reuses_receipt = False
    if previous is not None:
        expected = previous.source if previous.phase == "prepared" else previous.target
        if source != expected:
            message = "Installation operation disagrees with the active release receipt"
            raise IdentitySchemaError(message)
        if previous.phase != "ready":
            if (previous.target, previous.factory) != (target, factory):
                message = (
                    "Resume unfinished installation using its original image "
                    f"{previous.target}"
                )
                raise IdentitySchemaError(message)
            if previous.adopts_legacy:
                await _fence_legacy_runtime(connection)
            return previous
        if (previous.target, previous.factory) == (target, factory):
            return previous
        if not local_refresh or (
            previous.target != target
            and (previous.target, target) != _DEVELOPMENT_FORWARD
        ):
            await _verify_registered_switch(
                connection, previous.target, target, factory
            )
            reuses_receipt = True
    else:
        await _start_managed_deployment(
            connection, source, target, local_refresh=local_refresh
        )
    operation = _Operation(
        identity=uuid4(),
        source=source,
        target=target,
        factory=factory,
        adopts_legacy=previous is None and source is not None,
        reuses_receipt=reuses_receipt,
        phase="prepared",
    )
    values = operation.model_dump()
    if previous is None:
        await connection.execute(_OPERATION.insert().values(singleton=True, **values))
    else:
        await connection.execute(update(_OPERATION).values(**values))
    return operation


async def _advance(
    connection: AsyncConnection, operation: _Operation, phase: str
) -> None:
    result = await connection.execute(
        update(_OPERATION)
        .where(_OPERATION.c.identity == operation.identity)
        .values(phase=phase)
    )
    if result.rowcount != 1:
        message = "Deployment operation ownership changed"
        raise IdentitySchemaError(message)


async def _install_application(
    connection: AsyncConnection,
    container: AsyncContainer,
    operation: _Operation,
    *,
    local_refresh: bool,
) -> dict[str, object]:
    migrated = False
    if operation.phase == "prepared":
        database = await container.get(Database)
        schemas = DeploymentSchema(
            database.engine,
            await container.get(IdentitySchema),
            await container.get(Registry),
        )
        async with connection.begin():
            migrated = await schemas.migrate_on(
                connection,
                operation.target,
                refresh_local_factory=local_refresh,
                metadata_sources=await container.get(ISourceArchive),
                setup_fresh=operation.source is None,
            )
            await _advance(connection, operation, "schema_committed")
    with ensure_context():
        await (await container.get(VirtualIdentities)).ensure_system()
    await (await container.get(WorkflowHumanTasks)).backfill()
    publication = await container.get(ConfigurationAdministration)
    metadata = await publication.load_on_start(upgrade=True)
    async with connection.begin():
        await verify_deployment_runtime(connection, operation.target, operation.factory)
        await _advance(connection, operation, "ready")
    return {"version": operation.target, "migrated": migrated, "metadata": metadata}


async def _activate_registered_release(
    connection: AsyncConnection, container: AsyncContainer, operation: _Operation
) -> dict[str, object]:
    source = operation.source
    if source is None or operation.phase != "prepared":
        message = "Invalid registered release operation"
        raise IdentitySchemaError(message)
    async with connection.begin():
        await _verify_registered_switch(
            connection, source, operation.target, operation.factory
        )
        committed = await connection.scalar(select(resources.c.source_digest))
        await (await container.get(ISourceArchive)).recover_pending(committed)
        await activate_deployment(connection, operation.target, operation.factory)
        await _advance(connection, operation, "ready")
    return {"version": operation.target, "migrated": False, "metadata": None}


async def run_transition(
    container: AsyncContainer, release: str, *, local_refresh: bool = False
) -> dict[str, object]:
    database = await container.get(Database)
    settings = await container.get(Settings)
    configuration = _configuration_root(settings)
    target, factory = product_version(release), _factory()
    async with database.engine.connect() as connection:
        try:
            async with connection.begin():
                if (
                    await connection.scalar(select(func.pg_try_advisory_lock(_LOCK)))
                    is not True
                ):
                    message = "Another installation owns the database transition"
                    raise IdentitySchemaError(message)
                await _verify_owner(connection)
                operation = await _reserve_operation(
                    connection, target, factory, local_refresh=local_refresh
                )
                if operation.phase == "ready":
                    await verify_deployment_runtime(connection, target, factory)
                    return {"version": target, "migrated": False, "metadata": None}
            async with volume_lease(configuration, exclusive=True):
                if operation.reuses_receipt:
                    return await _activate_registered_release(
                        connection, container, operation
                    )
                return await _install_application(
                    connection, container, operation, local_refresh=local_refresh
                )
        finally:
            # A disconnected owner cannot return a session advisory lock to the pool.
            await connection.invalidate()
