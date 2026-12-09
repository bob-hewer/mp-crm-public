"""Version one of the image-independent SQL transition package format."""

from __future__ import annotations

import hashlib
import re
from importlib.resources import files
from itertools import pairwise
from typing import TYPE_CHECKING, Annotated, Literal

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    ValidationError,
    ValidationInfo,
    field_validator,
    model_validator,
)
from sqlalchemy.ext.asyncio import AsyncConnection

from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.product_version import product_version, version_parts
from mp_crm.orm.deployment import storage_contract
from mp_crm.orm.deployment_state import (
    canonical_service_definition,
    owner_service_contract,
)
from mp_crm.orm.factory_schema import read_factory_digest
from mp_crm.resources.metadata_file_io import encode_json, read_bytes, write_bytes

if TYPE_CHECKING:
    from collections.abc import Iterable
    from pathlib import Path

PROTOCOL_FLOOR = "0.1.0-alpha.3"
Digest = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]
_STATEMENT = re.compile(
    r"(?:ALTER\s+TABLE|CREATE\s+(?:TABLE|(?:UNIQUE\s+)?INDEX|(?:OR\s+REPLACE\s+)?VIEW)|"
    r"DROP\s+INDEX|UPDATE|INSERT\s+INTO|DELETE\s+FROM|SELECT)\s+",
    re.IGNORECASE,
)
_CHECK = re.compile(r"SELECT\s+", re.IGNORECASE)


def _version(value: str) -> str:
    if product_version(value) != value or version_parts(value) < version_parts(
        PROTOCOL_FLOOR
    ):
        message = "Version is outside the deployment package protocol"
        raise ValueError(message)
    return value


def _digest(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


class _Manifest(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid", strict=True)


class Shape(_Manifest):
    factory: Digest
    service: dict[str, Digest] = Field(min_length=1)


class Direction(_Manifest):
    checks: tuple[str, ...]
    statements: tuple[str, ...]
    postconditions: tuple[str, ...] = ()

    @field_validator("checks", "statements", "postconditions")
    @classmethod
    def check_sql(
        cls, statements: tuple[str, ...], info: ValidationInfo
    ) -> tuple[str, ...]:
        grammar = _STATEMENT if info.field_name == "statements" else _CHECK
        if any(
            ";" in sql or "\0" in sql or not grammar.match(sql.lstrip())
            for sql in statements
        ):
            message = "Unsupported SQL in deployment package"
            raise ValueError(message)
        return statements


class Package(_Manifest):
    format: Literal[1] = 1
    source: Annotated[str, Field(alias="from")]
    target: Annotated[str, Field(alias="to")]
    before: Shape
    after: Shape
    forward: Direction
    reverse: Direction | None

    @model_validator(mode="after")
    def validate_order(self) -> Package:
        if version_parts(_version(self.source)) >= version_parts(_version(self.target)):
            message = "Deployment edges must be in ascending release order"
            raise ValueError(message)
        return self

    @property
    def identity(self) -> str:
        return f"{self.source}--{self.target}"

    @property
    def payload(self) -> bytes:
        return encode_json(self.model_dump(mode="json", by_alias=True))

    @property
    def checksum(self) -> str:
        return _digest(self.payload)


class Catalog(_Manifest):
    format: Literal[1]
    rollback_floor: str
    transitions: tuple[Package, ...]

    @model_validator(mode="after")
    def validate_chain(self) -> Catalog:
        _version(self.rollback_floor)
        assert_linear(self.transitions)
        return self


def assert_linear(packages: Iterable[Package]) -> None:
    packages = sorted(packages, key=lambda item: version_parts(item.source))
    for previous, following in pairwise(packages):
        if previous.target != following.source:
            message = "Deployment packages must describe one linear release chain"
            raise ValueError(message)


def image_catalog() -> Catalog:
    try:
        raw = (
            files("mp_crm").joinpath("data", "deployment", "catalog.json").read_bytes()
        )
        return Catalog.model_validate_json(raw)
    except (OSError, ValidationError, IdentitySchemaError) as error:
        message = "Cannot read the image's deployment package catalog"
        raise IdentitySchemaError(message) from error


class PackageStore:
    def __init__(self, path: Path) -> None:
        self._root = path / "packages"

    def _path(self, checksum: str) -> Path:
        if not re.fullmatch(r"[0-9a-f]{64}", checksum):
            message = "Invalid saved deployment package checksum"
            raise IdentitySchemaError(message)
        return self._root / (checksum + ".json")

    def persist(self, packages: Iterable[Package]) -> None:
        for package in packages:
            path = self._path(package.checksum)
            if not write_bytes(path, package.payload, expected=None):
                self.read(package.checksum)

    def read(self, checksum: str) -> Package:
        raw = read_bytes(self._path(checksum))
        if raw is None:
            message = f"Saved deployment package {checksum} is missing"
            raise IdentitySchemaError(message)
        if _digest(raw) != checksum:
            message = f"Saved deployment package {checksum} has an invalid checksum"
            raise IdentitySchemaError(message)
        try:
            return Package.model_validate_json(raw)
        except (ValidationError, IdentitySchemaError) as error:
            message = f"Saved deployment package {checksum} has an unsupported format"
            raise IdentitySchemaError(message) from error


def plan_route(
    source: str, target: str, packages: Iterable[Package], *, floor: str
) -> tuple[Package, ...]:
    reverse = version_parts(source) > version_parts(target)
    if reverse and version_parts(target) < version_parts(floor):
        message = (
            f"Unsupported rollback to {target}; the minimum supported target is {floor}"
        )
        raise IdentitySchemaError(message)
    edges = {
        package.target if reverse else package.source: package for package in packages
    }
    cursor = source
    route: list[Package] = []
    while cursor != target and (edge := edges.get(cursor)) is not None:
        if reverse and edge.reverse is None:
            break
        route.append(edge)
        cursor = edge.source if reverse else edge.target
    if cursor == target:
        return tuple(route)
    operation = "rollback" if reverse else "upgrade"
    message = (
        f"No supported {operation} package from {source} to {target}; "
        f"the minimum rollback target is {floor}"
    )
    raise IdentitySchemaError(message)


def service_hashes(physical: dict[str, str]) -> dict[str, str]:
    return {
        table: _digest(canonical_service_definition(definition).encode())
        for table, definition in owner_service_contract(physical).items()
    }


async def verify_shape(connection: AsyncConnection, shape: Shape) -> dict[str, str]:
    physical = owner_service_contract(await connection.run_sync(storage_contract))
    hashes = service_hashes(physical)
    if await read_factory_digest(connection) != shape.factory or any(
        hashes.get(table) != digest for table, digest in shape.service.items()
    ):
        message = "Deployment package does not match the live factory or service schema"
        raise IdentitySchemaError(message)
    return physical


async def verify_checks(connection: AsyncConnection, checks: tuple[str, ...]) -> None:
    for sql in checks:
        result = await connection.exec_driver_sql(sql)
        if result.scalar_one_or_none() is not True:
            message = "A deployment package data preservation check failed"
            raise IdentitySchemaError(message)
