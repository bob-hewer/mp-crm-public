"""Install-owned Redis identity, prefix reservation, and resumable cache cleanup."""

from __future__ import annotations

import asyncio
import hashlib
import json
import sys
from base64 import urlsafe_b64decode, urlsafe_b64encode
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from itertools import batched
from typing import TYPE_CHECKING, NewType, cast
from uuid import UUID, uuid4

from cryptography.fernet import InvalidToken
from redis.asyncio import ConnectionPool, Redis
from redis.asyncio.retry import Retry
from redis.backoff import NoBackoff
from redis.exceptions import RedisError
from sqlalchemy import (
    Boolean,
    CheckConstraint,
    Column,
    LargeBinary,
    MetaData,
    String,
    Table,
    func,
    select,
    update,
)
from sqlalchemy.types import Uuid

from mp_crm.cache.redis_backend import connection_options
from mp_crm.core.cache.key import validate_namespace
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.security.secret_cipher import SecretCipher

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Sequence
    from pathlib import Path

    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.core.config import Settings

CacheNamespace = NewType("CacheNamespace", str)

_INSTANCE = Table(
    "redis_instance",
    MetaData(schema="mp_crm_deployment"),
    Column("singleton", Boolean, primary_key=True),
    Column("owner", Uuid, nullable=False),
    Column("generated_namespace", String(10), nullable=False),
    Column("active_namespace", String(64)),
    Column("active_url", LargeBinary),
    Column("pending_namespace", String(64)),
    Column("pending_url", LargeBinary),
    CheckConstraint("singleton", name="ck_redis_instance_singleton"),
    CheckConstraint("active_url IS NULL OR active_namespace IS NOT NULL"),
    CheckConstraint("pending_url IS NULL OR pending_namespace IS NOT NULL"),
)
_BATCH = 200
_RESERVATION_ATTEMPTS = 16
_CLEANUP_SWEEPS = 3
_LEGACY_BUNDLED_OWNER = UUID(int=0)
_PROVISIONAL_TTL_SECONDS = 600
_PROVISIONAL_SUFFIX = b":pending"

# This reservation is deliberately outside `mp-crm:<namespace>:`. A retired
# namespace still belongs to the same installation, including after a retry.
_OWNER_PREFIX = "mp-crm-namespace-owner:v1:"
_UNLINK = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('UNLINK', unpack(KEYS, 2))
return 1
"""
_RELEASE = """
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
"""
_CONFIRM = """
local current = redis.call('GET', KEYS[1])
if current == ARGV[2] then return 1 end
if current ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1
"""


@dataclass(frozen=True, slots=True)
class _Selection:
    namespace: str
    url: str = field(repr=False)


@dataclass(frozen=True, slots=True)
class _Instance:
    owner: UUID
    generated_namespace: str
    active: _Selection | None
    pending: _Selection | None


class _NamespaceOccupiedError(IdentitySchemaError):
    pass


def _key_path(settings: Settings) -> Path:
    return settings.file_storage_root / ".secrets" / "redis-deployment.key"


def _protect(settings: Settings, url: str) -> bytes | None:
    if not url:
        return None
    try:
        return SecretCipher(_key_path(settings)).seal(
            urlsafe_b64encode(url.encode()).decode("ascii")
        )
    except OSError, ValueError:
        message = "Could not protect the Redis deployment connection settings"
        raise IdentitySchemaError(message) from None


def _restore_url(settings: Settings, sealed: bytes | None) -> str:
    if sealed is None:
        return ""
    try:
        path = _key_path(settings)
        if not path.is_file():
            raise FileNotFoundError
        protected = SecretCipher(path).open(sealed)
        result = urlsafe_b64decode(protected).decode()
        connection_options(result)
    except InvalidToken, OSError, ValueError:
        message = "Redis deployment connection settings cannot be recovered"
        raise IdentitySchemaError(message) from None
    return result


def _read_selection(
    settings: Settings, namespace: str | None, sealed_url: bytes | None
) -> _Selection | None:
    if namespace is None:
        return None
    return _Selection(validate_namespace(namespace), _restore_url(settings, sealed_url))


async def _instance(
    connection: AsyncConnection, settings: Settings
) -> _Instance | None:
    if await connection.scalar(select(func.to_regclass(_INSTANCE.fullname))) is None:
        return None
    rows = (await connection.execute(select(_INSTANCE))).mappings().all()
    if len(rows) != 1 or rows[0]["singleton"] is not True:
        message = "Redis deployment state is missing or damaged"
        raise IdentitySchemaError(message)
    row = rows[0]
    return _Instance(
        owner=row["owner"],
        generated_namespace=validate_namespace(row["generated_namespace"]),
        active=_read_selection(settings, row["active_namespace"], row["active_url"]),
        pending=_read_selection(settings, row["pending_namespace"], row["pending_url"]),
    )


def _desired(instance: _Instance, settings: Settings) -> _Selection:
    return _Selection(
        settings.cache_namespace or instance.generated_namespace,
        settings.cache_redis_url.get_secret_value(),
    )


async def redis_transition_required(
    connection: AsyncConnection, settings: Settings
) -> bool:
    instance = await _instance(connection, settings)
    if instance is None:
        return True
    return instance.pending is not None or instance.active != _desired(
        instance, settings
    )


def _generated_namespace(owner: UUID, attempt: int = 0) -> str:
    if attempt == 0:
        return owner.hex[:10]
    return hashlib.sha256(owner.bytes + attempt.to_bytes(2)).hexdigest()[:10]


async def prepare_deployment_redis(
    connection: AsyncConnection, settings: Settings
) -> None:
    """Record the target selection in the caller's installation transaction."""
    instance = await _instance(connection, settings)
    if instance is None:
        owner = uuid4()
        instance = _Instance(owner, _generated_namespace(owner), None, None)
        desired = _desired(instance, settings)
        await connection.run_sync(_INSTANCE.create)
        await connection.execute(
            _INSTANCE.insert().values(
                singleton=True,
                owner=owner,
                generated_namespace=instance.generated_namespace,
                pending_namespace=desired.namespace,
                pending_url=_protect(settings, desired.url),
            )
        )
        return
    # Keep the committed endpoint and prefix available until all cleanup
    # finishes. A failed target can be replaced without contacting its Redis.
    desired = _desired(instance, settings)
    pending = None if instance.active == desired else desired
    if instance.pending != pending:
        await connection.execute(
            update(_INSTANCE).values(
                pending_namespace=pending.namespace if pending else None,
                pending_url=_protect(settings, pending.url) if pending else None,
            )
        )


@asynccontextmanager
async def _client(url: str) -> AsyncGenerator[Redis]:
    pool = ConnectionPool(
        **connection_options(url),
        decode_responses=False,
        protocol=3,
        socket_connect_timeout=5,
        socket_timeout=5,
        retry=Retry(NoBackoff(), 0),
    )
    cache = Redis.from_pool(pool)
    try:
        yield cache
    except RedisError:
        message = (
            "Redis deployment could not complete its prefix reservation or cleanup"
        )
        raise IdentitySchemaError(message) from None
    finally:
        await cache.aclose()


def _prefix(namespace: str) -> bytes:
    return f"mp-crm:{validate_namespace(namespace)}:".encode("ascii")


def _glob_literal(value: bytes) -> bytes:
    for char in (b"\\", b"*", b"?", b"[", b"]"):
        value = value.replace(char, b"\\" + char)
    return value


async def _scan_prefix(client: Redis, prefix: bytes) -> AsyncGenerator[list[bytes]]:
    pattern = _glob_literal(prefix) + b"*"
    cursor = 0
    while True:
        cursor, keys = await client.scan(  # pyright: ignore[reportUnknownMemberType]
            cursor, match=pattern, count=_BATCH
        )
        yield [key for key in keys if isinstance(key, bytes) and key.startswith(prefix)]
        if cursor == 0:
            return


async def _has_keys(client: Redis, prefix: bytes) -> bool:
    async for keys in _scan_prefix(client, prefix):
        if keys:
            return True
    return False


def _owner_key(namespace: str) -> str:
    return _OWNER_PREFIX + namespace


def _owned_marker(value: object, owner: UUID) -> bytes:
    if isinstance(value, bytes) and value.startswith(owner.hex.encode("ascii") + b":"):
        return value
    message = (
        "Redis namespace belongs to another installation or its ownership is ambiguous"
    )
    raise _NamespaceOccupiedError(message)


async def _reserve_namespace(
    client: Redis,
    namespace: str,
    owner: UUID,
    *,
    allow_populated: bool = False,
    provisional: bool = False,
) -> bytes:
    key = _owner_key(namespace)
    current = await client.get(key)
    if current is None:
        if not allow_populated and await _has_keys(client, _prefix(namespace)):
            message = (
                "Redis namespace contains existing keys and cannot establish "
                "exclusive ownership"
            )
            raise _NamespaceOccupiedError(message)
        # The second UUID identifies a particular Redis database even when it
        # is reachable through multiple host aliases or credentials.
        marker = f"{owner.hex}:{uuid4().hex}".encode("ascii")
        if provisional:
            marker += _PROVISIONAL_SUFFIX
        if await client.set(
            key, marker, nx=True, ex=_PROVISIONAL_TTL_SECONDS if provisional else None
        ):
            return marker
        current = await client.get(key)
    marker = _owned_marker(current, owner)
    if provisional or not marker.endswith(_PROVISIONAL_SUFFIX):
        return marker
    confirmed = marker.removesuffix(_PROVISIONAL_SUFFIX)
    if await client.eval(_CONFIRM, 1, key, marker, confirmed) != 1:
        message = "Redis namespace ownership changed during confirmation"
        raise _NamespaceOccupiedError(message)
    return confirmed


async def _unlink_owned(
    client: Redis, namespace: str, marker: bytes, keys: Sequence[bytes]
) -> None:
    removed: object = await client.eval(
        _UNLINK, len(keys) + 1, _owner_key(namespace), *keys, marker
    )
    if removed != 1:
        message = "Redis namespace ownership changed during cleanup"
        raise IdentitySchemaError(message)


async def _purge(client: Redis, namespace: str, marker: bytes) -> None:
    prefix = _prefix(namespace)
    for _ in range(_CLEANUP_SWEEPS):
        async for keys in _scan_prefix(client, prefix):
            for batch in batched(keys, _BATCH, strict=False):
                await _unlink_owned(client, namespace, marker, batch)
        if await client.get(_owner_key(namespace)) != marker:
            message = "Redis namespace ownership changed during cleanup"
            raise IdentitySchemaError(message)
        if not await _has_keys(client, prefix):
            return
    message = "Redis namespace still has keys after cleanup"
    raise IdentitySchemaError(message)


@dataclass(frozen=True, slots=True)
class _Reservation:
    namespace: str
    marker: bytes | None


async def _reserve_target(
    instance: _Instance, selected: _Selection, *, automatic: bool
) -> _Reservation:
    if not selected.url:
        return _Reservation(selected.namespace, None)
    # First allocation can choose another deterministic candidate if a shared
    # Redis already owns the generated prefix. Later starts keep the identifier.
    attempts = _RESERVATION_ATTEMPTS if automatic and instance.active is None else 1
    async with _client(selected.url) as client:
        for attempt in range(attempts):
            namespace = (
                selected.namespace
                if attempt == 0
                else _generated_namespace(instance.owner, attempt)
            )
            try:
                known_prefix = (
                    instance.active is not None
                    and instance.active.namespace == namespace
                    and _same_redis_database(instance.active.url, selected.url)
                )
                marker = await _reserve_namespace(
                    client,
                    namespace,
                    instance.owner,
                    allow_populated=known_prefix,
                    provisional=not known_prefix,
                )
            except _NamespaceOccupiedError:
                if attempt + 1 == attempts:
                    raise
            else:
                return _Reservation(namespace, marker)
    message = "Redis could not reserve an instance namespace"
    raise IdentitySchemaError(message)


def _redis_address(url: str) -> tuple[str | None, int, int]:
    options = connection_options(url)
    # TLS and authentication are connection settings for this Redis database.
    return options.get("host"), options.get("port", 6379), options.get("db", 0)


def _same_redis_database(old: str, selected: str) -> bool:
    return bool(old and selected) and _redis_address(old) == _redis_address(selected)


async def _clear_old(
    instance: _Instance,
    selected: _Selection,
    reserved: _Reservation,
    *,
    invalidate_current: bool,
) -> None:
    old = instance.active
    if old is None or not old.url:
        return
    same_prefix = old.namespace == reserved.namespace
    same_address = _same_redis_database(old.url, selected.url)
    if same_prefix and same_address and not invalidate_current:
        return
    # Use the validated target connection for the same database.
    async with _client(selected.url if same_address else old.url) as client:
        marker = await _reserve_namespace(
            client, old.namespace, instance.owner, allow_populated=True
        )
        if (
            not invalidate_current
            and same_prefix
            and reserved.marker is not None
            and marker == reserved.marker.removesuffix(_PROVISIONAL_SUFFIX)
        ):
            return
        await _purge(client, old.namespace, marker)


async def reconcile_deployment_redis(
    connection: AsyncConnection, settings: Settings, *, invalidate_current: bool = False
) -> None:
    """Run after writers drain. Commit selection only after old keys are gone."""
    instance = await _instance(connection, settings)
    if instance is None:
        message = "Redis deployment was not prepared"
        raise IdentitySchemaError(message)
    selected = _desired(instance, settings)
    expected = instance.pending if instance.pending is not None else instance.active
    if expected != selected:
        message = "Redis deployment settings changed before installation"
        raise IdentitySchemaError(message)
    if instance.pending is None:
        if selected.url:
            async with _client(selected.url) as client:
                marker = await _reserve_namespace(
                    client, selected.namespace, instance.owner, allow_populated=True
                )
                if invalidate_current:
                    await _purge(client, selected.namespace, marker)
        return
    reserved = await _reserve_target(
        instance, selected, automatic=not settings.cache_namespace
    )
    await _clear_old(
        instance, selected, reserved, invalidate_current=invalidate_current
    )
    await connection.execute(
        update(_INSTANCE).values(
            generated_namespace=instance.generated_namespace
            if settings.cache_namespace
            else reserved.namespace,
            active_namespace=reserved.namespace,
            active_url=_protect(settings, selected.url),
            pending_namespace=None,
            pending_url=None,
        )
    )


async def installed_redis_namespace(
    connection: AsyncConnection,
    settings: Settings,
    *,
    verify_reservation: bool = False,
) -> str:
    instance = await _instance(connection, settings)
    if (
        instance is None
        or instance.pending is not None
        or instance.active is None
        or instance.active != _desired(instance, settings)
    ):
        message = "Redis settings have not been admitted by the deployment installer"
        raise IdentitySchemaError(message)
    if verify_reservation and instance.active.url:
        async with _client(instance.active.url) as client:
            await _reserve_namespace(
                client, instance.active.namespace, instance.owner, allow_populated=True
            )
    return instance.active.namespace


async def verify_deployment_redis(
    connection: AsyncConnection, settings: Settings
) -> None:
    """Restore reservation after a Redis restart without deleting cached data."""
    if settings.cache_redis_url.get_secret_value():
        await installed_redis_namespace(connection, settings, verify_reservation=True)


async def clear_legacy_redis(url: str, namespace: str, *, bundled: bool) -> None:
    """Clear a quiesced alpha namespace when its bundled endpoint proves isolation."""
    validate_namespace(namespace)
    if not url:
        return
    async with _client(url) as client:
        if not bundled:
            if await _has_keys(client, _prefix(namespace)):
                message = (
                    "Legacy external Redis prefix cannot establish exclusive ownership"
                )
                raise IdentitySchemaError(message)
            return
        marker = await _reserve_namespace(
            client, namespace, _LEGACY_BUNDLED_OWNER, allow_populated=True
        )
        await _purge(client, namespace, marker)
        await client.eval(_RELEASE, 1, _owner_key(namespace), marker)


def _legacy_input() -> tuple[str, str, bool]:
    request: object = json.load(sys.stdin)
    if not isinstance(request, dict):
        raise TypeError
    data = cast("dict[str, object]", request)
    if data.keys() != {"url", "namespace", "bundled"}:
        raise ValueError
    url, namespace, bundled = data["url"], data["namespace"], data["bundled"]
    if (
        not isinstance(url, str)
        or not isinstance(namespace, str)
        or not isinstance(bundled, bool)
    ):
        raise TypeError
    return url, namespace, bundled


def legacy_main() -> None:
    """Only for the bounded legacy conversion, after stopping its old writers."""
    try:
        url, namespace, bundled = _legacy_input()
        asyncio.run(clear_legacy_redis(url, namespace, bundled=bundled))
    except IdentitySchemaError as error:
        sys.exit(f"Legacy Redis cleanup failed: {error}")
    except ValueError, TypeError:
        sys.exit("Invalid legacy Redis connection or namespace")


if __name__ == "__main__":
    legacy_main()
