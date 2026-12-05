"""Argon2id adapter compatible with the existing Nest account policy."""

import asyncio
import base64
import binascii
import secrets

from argon2 import Parameters, PasswordHasher, Type, extract_parameters
from argon2.exceptions import InvalidHashError, VerificationError

from mp_crm.core.identity.validation import validate_password


class Argon2PasswordHasher:
    def __init__(self) -> None:
        self._hasher = PasswordHasher(
            time_cost=2,
            memory_cost=19_456,
            parallelism=1,
            hash_len=32,
            salt_len=16,
            type=Type.ID,
        )
        self._dummy_hash: str | None = None

    async def hash(self, password: str) -> str:
        validate_password(password)
        return await asyncio.to_thread(self._hasher.hash, password)

    async def verify(self, password: str, encoded_hash: str) -> bool:
        validate_password(password, new_password=False)
        return await asyncio.to_thread(self._verify, password, encoded_hash)

    def _verify(self, password: str, encoded_hash: str) -> bool:
        if _bounded_parameters(encoded_hash) is None:
            return False
        try:
            return self._hasher.verify(encoded_hash, password)
        except (InvalidHashError, VerificationError):
            return False

    async def dummy_verify(self, password: str) -> None:
        if self._dummy_hash is None:
            self._dummy_hash = await self.hash(secrets.token_urlsafe(32))
        await self.verify(password, self._dummy_hash)


def _bounded_parameters(encoded: object) -> Parameters | None:
    max_length, max_memory, max_time, max_parallelism = 512, 262_144, 10, 8
    if not isinstance(encoded, str) or len(encoded) > max_length:
        return None
    try:
        params = extract_parameters(encoded)
    except InvalidHashError:
        return None
    if (
        params.type is not Type.ID
        or params.memory_cost > max_memory
        or params.time_cost > max_time
        or params.parallelism > max_parallelism
    ):
        return None
    return params


def supported_password_hash(encoded: object) -> bool:
    """Check an imported PHC string without running the password hash."""
    min_salt, min_digest = 8, 4
    if not isinstance(encoded, str) or (params := _bounded_parameters(encoded)) is None:
        return False
    try:
        salt, digest = encoded.rsplit("$", 2)[-2:]
        for part in (salt, digest):
            raw = base64.b64decode(part + "=" * (-len(part) % 4), validate=True)
            if base64.b64encode(raw).decode().rstrip("=") != part:
                return False
    except (ValueError, binascii.Error):
        return False
    # Older PHC strings omit the version field. libargon2 accepts that
    # encoding while argon2-cffi supplies a synthetic version during parsing.
    legacy = encoded.startswith("$argon2id$m=")
    header = "$argon2id$" if legacy else f"$argon2id$v={params.version}$"
    costs = f"m={params.memory_cost},t={params.time_cost},p={params.parallelism}"
    expected = f"{header}{costs}${salt}${digest}"
    return (
        encoded == expected
        and (legacy or params.version in (16, 19))
        and params.parallelism >= 1
        and params.memory_cost >= 8 * params.parallelism
        and params.time_cost >= 1
        and params.salt_len >= min_salt
        and params.hash_len >= min_digest
    )
