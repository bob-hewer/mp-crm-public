"""Database authority for persisted deployment package bytes and per-operation plan."""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING

from sqlalchemy import Column, MetaData, String, Table, func, select
from sqlalchemy.dialects.postgresql import JSONB, insert
from sqlalchemy.types import Uuid

from mp_crm.bootstrap.deployment_packages import (
    PROTOCOL_FLOOR,
    Catalog,
    PackageStore,
    assert_linear,
)
from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.product_version import version_parts
from mp_crm.orm.deployment_state import CONTRACTS
from mp_crm.resources.metadata_file_io import encode_json

if TYPE_CHECKING:
    from uuid import UUID

    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.bootstrap.deployment_packages import Package

_CONTROL = MetaData(schema="mp_crm_deployment")
_PACKAGES = Table(
    "packages",
    _CONTROL,
    Column("edge", String(84), primary_key=True),
    Column("checksum", String(64), nullable=False),
)
_FLOORS = Table(
    "release_floors",
    _CONTROL,
    Column("release", String(40), primary_key=True),
    Column("rollback_floor", String(40), nullable=False),
)
_PLANS = Table(
    "plans",
    _CONTROL,
    Column("operation", Uuid, primary_key=True),
    Column("checksums", JSONB, nullable=False),
    Column("plan_checksum", String(64), nullable=False),
)


class TransitionPackages:
    def __init__(self, store: PackageStore, catalog: Catalog) -> None:
        self.store = store
        self.catalog = catalog

    async def available(self, connection: AsyncConnection) -> tuple[Package, ...]:
        packages = {package.identity: package for package in self.catalog.transitions}
        if (
            await connection.scalar(select(func.to_regclass(_PACKAGES.fullname)))
            is not None
        ):
            for identity, checksum in await connection.execute(select(_PACKAGES)):
                package = packages.get(identity)
                if package is None:
                    package = self.store.read(checksum)
                if package.identity != identity or package.checksum != checksum:
                    message = (
                        "Deployment catalog attempts to replace an immutable package"
                    )
                    raise IdentitySchemaError(message)
                packages[identity] = package
        try:
            assert_linear(packages.values())
        except ValueError as error:
            raise IdentitySchemaError(str(error)) from error
        return tuple(packages.values())

    async def floor(self, connection: AsyncConnection) -> str:
        if await connection.scalar(select(func.to_regclass(_FLOORS.fullname))) is None:
            return PROTOCOL_FLOOR
        floors = await connection.scalars(
            select(_FLOORS.c.rollback_floor).join(
                CONTRACTS, CONTRACTS.c.version == _FLOORS.c.release
            )
        )
        # A committed release receipt makes its declared floor effective. An
        # intermediate image cannot lower a boundary this database crossed.
        return max(floors.all(), key=version_parts, default=PROTOCOL_FLOOR)

    async def prepare(
        self,
        connection: AsyncConnection,
        operation: UUID,
        target: str,
        route: tuple[Package, ...],
    ) -> None:
        self.store.persist((*self.catalog.transitions, *route))
        await connection.run_sync(_CONTROL.create_all)
        if self.catalog.transitions:
            await connection.execute(
                insert(_PACKAGES).on_conflict_do_nothing(),
                [
                    {"edge": package.identity, "checksum": package.checksum}
                    for package in self.catalog.transitions
                ],
            )
        recorded = await connection.scalar(
            select(_FLOORS.c.rollback_floor).where(_FLOORS.c.release == target)
        )
        if recorded is not None and recorded != self.catalog.rollback_floor:
            message = "The selected image changed this release's rollback floor"
            raise IdentitySchemaError(message)
        await connection.execute(
            insert(_FLOORS)
            .values(
                release=target,
                rollback_floor=self.catalog.rollback_floor,
            )
            .on_conflict_do_nothing()
        )
        checksums = [package.checksum for package in route]
        await connection.execute(
            _PLANS.insert().values(
                operation=operation,
                checksums=checksums,
                plan_checksum=hashlib.sha256(encode_json(checksums)).hexdigest(),
            )
        )

    async def resume(
        self, connection: AsyncConnection, operation: UUID
    ) -> tuple[Package, ...]:
        if await connection.scalar(select(func.to_regclass(_PLANS.fullname))) is None:
            message = "Unfinished deployment lacks a persisted transition plan"
            raise IdentitySchemaError(message)
        result = await connection.execute(
            select(_PLANS.c.checksums, _PLANS.c.plan_checksum).where(
                _PLANS.c.operation == operation
            )
        )
        row = result.one_or_none()
        if row is None:
            message = "Unfinished deployment lacks a persisted transition plan"
            raise IdentitySchemaError(message)
        checksums: object = row.checksums
        if (
            not is_object_array(checksums)
            or hashlib.sha256(encode_json(checksums)).hexdigest() != row.plan_checksum
            or not all(isinstance(item, str) for item in checksums)
        ):
            message = "Invalid checksum or format of persisted deployment plan"
            raise IdentitySchemaError(message)
        return tuple(
            self.store.read(item) for item in checksums if isinstance(item, str)
        )
