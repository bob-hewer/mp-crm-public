"""Install-owned release admission for the single-owner Compose deployment."""

from __future__ import annotations

import asyncio
import os
from contextlib import asynccontextmanager, contextmanager
from dataclasses import dataclass
from importlib.metadata import version
from pathlib import Path
from typing import TYPE_CHECKING, Literal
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
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import OperationalError
from sqlalchemy.schema import CreateSchema
from sqlalchemy.types import Uuid

from mp_crm.bootstrap.deployment_history import TransitionPackages
from mp_crm.bootstrap.deployment_packages import (
    PROTOCOL_FLOOR,
    PackageStore,
    image_catalog,
    plan_route,
    verify_checks,
    verify_shape,
)
from mp_crm.bootstrap.deployment_redis import (
    prepare_deployment_redis,
    reconcile_deployment_redis,
    redis_transition_required,
    verify_deployment_redis,
)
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
from mp_crm.orm.deployment import RELEASES, DeploymentSchema, storage_contract
from mp_crm.orm.deployment_runtime import verify_deployment_runtime
from mp_crm.orm.deployment_state import (
    active_deployment,
    record_deployment,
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

    from dishka import AsyncContainer
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncEngine

    from mp_crm.bootstrap.deployment_packages import Direction, Package, Shape

_LOCK = 0x4D5043524D444550
_CONTROL_SCHEMA = "mp_crm_deployment"
_LEGACY_RELEASES = frozenset({"0.1.0-alpha.1", "0.1.0-alpha.2"})
_LEGACY_TARGETS = frozenset({"0.1.0-alpha.2", "0.1.0-alpha.3"})
_OPERATION = Table(
    "operation",
    MetaData(schema=_CONTROL_SCHEMA),
    Column("singleton", Boolean, primary_key=True),
    Column("identity", Uuid, nullable=False),
    Column("source", String(40)),
    Column("target", String(40), nullable=False),
    Column("factory", String(64), nullable=False),
    Column("adopts_legacy", Boolean, nullable=False),
    Column("reuses_receipt", Boolean, key="uses_packages", nullable=False),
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
    uses_packages: bool
    phase: Literal["prepared", "schema_committed", "ready"]


@dataclass(frozen=True)
class _Reservation:
    operation: _Operation
    route: tuple[Package, ...] = ()
    persist: bool = False
    initialize: bool = False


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
            {
                column.key: rows[0][column]
                for column in _OPERATION.c
                if column.key != "singleton"
            }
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
    active = await active_deployment(connection)
    crm_tables = (
        list((await release_contract(connection, active.version)).service_contract)
        if active is not None
        else []
    )
    valid = await connection.scalar(
        text("""
        WITH crm_relations AS (
            SELECT c.oid, c.relowner
            FROM pg_class c
            WHERE c.relnamespace = current_schema()::regnamespace
              AND (c.relname = ANY(:crm_tables)
                   OR c.relname = 'mp_workflow_name_sequence'
                   OR starts_with(c.relname, 'record_')
                   OR starts_with(c.relname, 'rel_'))
        )
        SELECT has_database_privilege(current_database(), 'CREATE')
          AND has_schema_privilege(current_schema(), 'USAGE')
          AND has_schema_privilege(current_schema(), 'CREATE')
          AND NOT EXISTS (
              SELECT 1 FROM crm_relations c WHERE NOT pg_has_role(c.relowner, 'USAGE')
          )
          AND NOT EXISTS (
              SELECT 1 FROM pg_trigger t
              JOIN crm_relations c ON t.tgrelid = c.oid
              JOIN pg_proc p ON t.tgfoid = p.oid
              WHERE NOT t.tgisinternal AND NOT pg_has_role(p.proowner, 'USAGE')
          )
    """),
        {"crm_tables": crm_tables},
    )
    if valid is not True:
        message = (
            "The PostgreSQL login needs CREATE on the CRM database and schema "
            "and ownership of CRM objects"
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


async def _validate_legacy(
    connection: AsyncConnection,
    source: str,
    target: str,
    *,
    local_refresh: bool,
    needs_fence: bool,
) -> None:
    allowed = (
        source in _LEGACY_RELEASES
        and target in _LEGACY_TARGETS
        and version_parts(source) <= version_parts(target)
        and (
            local_refresh
            or (
                target == PROTOCOL_FLOOR
                and os.environ.get("MP_CRM_LEGACY_ADOPTION") == "1"
            )
        )
    )
    if not allowed:
        message = (
            "This legacy installation requires the alpha.1/alpha.2 ownership "
            "handoff before adopting the maintained deployment"
        )
        raise IdentitySchemaError(message)
    if needs_fence:
        await _fence_legacy_runtime(connection)


async def _plan_operation(  # noqa: PLR0913, C901, PLR0912 - shared transaction for explicit journal phases.
    connection: AsyncConnection,
    packages: TransitionPackages,
    target: str,
    factory: str,
    *,
    local_refresh: bool,
    refresh_settings: bool = False,
) -> _Reservation:
    previous = await _read_operation(connection)
    source = await _source_version(connection)
    route: tuple[Package, ...] = ()
    adopts_legacy = False
    if previous is not None:
        expected = previous.source if previous.phase == "prepared" else previous.target
        if source != expected:
            message = "Installation operation disagrees with the active release receipt"
            raise IdentitySchemaError(message)
        if previous.phase != "ready":
            if (previous.target, previous.factory) != (target, factory):
                if (
                    previous.phase == "prepared"
                    and previous.uses_packages
                    and target == previous.source
                ):
                    await verify_deployment_runtime(connection, target, factory)
                    # No package SQL has committed. The source image can safely
                    # reopen its unchanged data after validating Redis settings.
                    return _Reservation(
                        _Operation(
                            identity=uuid4(),
                            source=target,
                            target=target,
                            factory=factory,
                            adopts_legacy=False,
                            uses_packages=False,
                            phase="prepared",
                        ),
                        persist=True,
                    )
                message = (
                    "Resume unfinished installation using its original image "
                    f"{previous.target}"
                )
                raise IdentitySchemaError(message)
            if previous.adopts_legacy:
                await _fence_legacy_runtime(connection)
            route = await packages.resume(connection, previous.identity)
            if previous.uses_packages:
                _verify_route(_package_source(previous), target, factory, route)
            elif route:
                message = "The unfinished install has an unexpected migration plan"
                raise IdentitySchemaError(message)
            return _Reservation(previous, route)
        if (previous.target, previous.factory) == (
            target,
            factory,
        ) and not refresh_settings:
            return _Reservation(previous, route)
    if source is not None:
        if source in _LEGACY_RELEASES and (previous is None or source != target):
            await _validate_legacy(
                connection,
                source,
                target,
                local_refresh=local_refresh,
                needs_fence=previous is None,
            )
            adopts_legacy = previous is None
        elif source != target:
            available = await packages.available(connection)
            floor = await packages.floor(connection)
            route = plan_route(source, target, available, floor=floor)
            _verify_route(source, target, factory, route)
            await _verify_package_start(connection, source, route[0])
            _, _, _, direction = _oriented(route[0], source)
            await verify_checks(connection, direction.checks)
        elif not local_refresh and (previous is None or previous.factory != factory):
            message = (
                "Selected image differs from the factory receipt for the same release"
            )
            raise IdentitySchemaError(message)
    if previous is None and source is not None and not adopts_legacy:
        message = "An installed deployment lacks its operation journal"
        raise IdentitySchemaError(message)
    operation = _Operation(
        identity=uuid4(),
        source=source,
        target=target,
        factory=factory,
        adopts_legacy=adopts_legacy,
        uses_packages=bool(route),
        phase="prepared",
    )
    return _Reservation(operation, route, persist=True, initialize=previous is None)


async def _record_reservation(
    connection: AsyncConnection, packages: TransitionPackages, plan: _Reservation
) -> None:
    if not plan.persist:
        return
    if plan.initialize:
        await connection.execute(CreateSchema(_CONTROL_SCHEMA))
        await connection.run_sync(_OPERATION.metadata.create_all)
    operation = plan.operation
    await packages.prepare(connection, operation.identity, operation.target, plan.route)
    values = operation.model_dump()
    if plan.initialize:
        await connection.execute(_OPERATION.insert().values(singleton=True, **values))
    else:
        await connection.execute(update(_OPERATION).values(**values))


def _package_source(operation: _Operation) -> str:
    if operation.source is None:
        message = "A deployment package requires a recorded source version"
        raise IdentitySchemaError(message)
    return operation.source


def _oriented(package: Package, source: str) -> tuple[str, Shape, Shape, Direction]:
    if source == package.source:
        return package.target, package.before, package.after, package.forward
    if source == package.target and package.reverse is not None:
        return package.source, package.after, package.before, package.reverse
    message = (
        "The saved migration steps do not connect the installed and selected releases"
    )
    raise IdentitySchemaError(message)


def _verify_route(
    source: str, target: str, factory: str, route: tuple[Package, ...]
) -> None:
    cursor = source
    versions = {source}
    selected_factory: str | None = None
    for package in route:
        cursor, before, after, _ = _oriented(package, cursor)
        if cursor in versions or (
            selected_factory is not None and before.factory != selected_factory
        ):
            message = "The saved migration path contains incompatible adjacent steps"
            raise IdentitySchemaError(message)
        versions.add(cursor)
        selected_factory = after.factory
    if cursor != target or selected_factory != factory:
        message = (
            "The saved migration path does not match the selected image or its factory"
        )
        raise IdentitySchemaError(message)


async def _verify_package_start(
    connection: AsyncConnection, source: str, package: Package
) -> None:
    receipt = await release_contract(connection, source)
    verify_service_compatibility(receipt, await connection.run_sync(storage_contract))
    _, before, _, _ = _oriented(package, source)
    await verify_shape(connection, before)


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
    if not operation.uses_packages:
        with ensure_context():
            await (await container.get(VirtualIdentities)).ensure_system()
        await (await container.get(WorkflowHumanTasks)).backfill()
    publication = await container.get(ConfigurationAdministration)
    if operation.source is None or (local_refresh and not operation.uses_packages):
        metadata = await publication.load_on_start(upgrade=True)
    else:
        metadata = await publication.rebase_after_deploy()
    async with connection.begin():
        await verify_deployment_runtime(connection, operation.target, operation.factory)
        await _advance(connection, operation, "ready")
    return {"version": operation.target, "migrated": migrated, "metadata": metadata}


async def _apply_packages(
    connection: AsyncConnection,
    container: AsyncContainer,
    operation: _Operation,
    route: tuple[Package, ...],
) -> None:
    if operation.phase != "prepared":
        return
    source = _package_source(operation)
    async with connection.begin():
        await DeploymentSchema.lock_schema(connection)
        await _verify_package_start(connection, source, route[0])
        staging = await container.get(ISourceArchive)
        committed = await connection.scalar(select(resources.c.source_digest))
        await staging.recover_pending(committed)
        cursor = source
        for package in route:
            next_version, before, after, direction = _oriented(package, cursor)
            await verify_shape(connection, before)
            await verify_checks(connection, direction.checks)
            for sql in direction.statements:
                await connection.exec_driver_sql(sql)
            service = await verify_shape(connection, after)
            await verify_checks(connection, direction.postconditions)
            await record_deployment(
                connection,
                next_version,
                after.factory,
                {table: service[table] for table in after.service},
                immutable=True,
            )
            await connection.execute(
                insert(RELEASES).values(version=next_version).on_conflict_do_nothing()
            )
            cursor = next_version
        await verify_deployment_runtime(connection, operation.target, operation.factory)
        await _advance(connection, operation, "schema_committed")


@asynccontextmanager
async def _database_ready(engine: AsyncEngine) -> AsyncGenerator[AsyncConnection]:
    try:
        async with asyncio.timeout(30):
            while True:
                try:
                    connection = await engine.connect()
                except OperationalError:
                    await asyncio.sleep(1)
                else:
                    break
    except TimeoutError:
        message = "PostgreSQL did not accept the configured CRM connection"
        raise IdentitySchemaError(message) from None
    try:
        yield connection
    finally:
        await connection.close()


async def run_transition(
    container: AsyncContainer,
    release: str,
    *,
    local_refresh: bool = False,
    deploy_root: Path | None = None,
) -> dict[str, object]:
    database = await container.get(Database)
    settings = await container.get(Settings)
    configuration = _configuration_root(settings)
    target, factory = product_version(release), _factory()
    catalog = image_catalog()
    packages = TransitionPackages(
        PackageStore(deploy_root or (configuration.parent / "deploy")), catalog
    )
    async with _database_ready(database.engine) as connection:
        try:
            async with connection.begin():
                await connection.exec_driver_sql("SET TRANSACTION READ ONLY")
                if (
                    await connection.scalar(select(func.pg_try_advisory_lock(_LOCK)))
                    is not True
                ):
                    message = "Another installation owns the database transition"
                    raise IdentitySchemaError(message)
                await _verify_owner(connection)
                settings_changed = await redis_transition_required(connection, settings)
                plan = await _plan_operation(
                    connection,
                    packages,
                    target,
                    factory,
                    local_refresh=local_refresh,
                    refresh_settings=settings_changed,
                )
                operation = plan.operation
                if operation.phase == "ready":
                    await verify_deployment_runtime(connection, target, factory)
                    await verify_deployment_redis(connection, settings)
                    return {"version": target, "migrated": False, "metadata": None}
            async with connection.begin():
                await _record_reservation(connection, packages, plan)
                await prepare_deployment_redis(connection, settings)
            async with volume_lease(configuration, exclusive=True):
                async with connection.begin():
                    await reconcile_deployment_redis(
                        connection,
                        settings,
                        invalidate_current=(
                            operation.phase == "prepared"
                            and operation.source is not None
                            and operation.source != operation.target
                        ),
                    )
                    if (
                        operation.phase == "prepared"
                        and operation.source == target
                        and await read_factory_digest(connection) == factory
                    ):
                        await verify_deployment_runtime(connection, target, factory)
                        await _advance(connection, operation, "ready")
                        return {"version": target, "migrated": False, "metadata": None}
                if operation.uses_packages:
                    await _apply_packages(connection, container, operation, plan.route)
                    operation = operation.model_copy(
                        update={"phase": "schema_committed"}
                    )
                return await _install_application(
                    connection, container, operation, local_refresh=local_refresh
                )
        finally:
            # A disconnected owner cannot return a session advisory lock to the pool.
            await connection.invalidate()
