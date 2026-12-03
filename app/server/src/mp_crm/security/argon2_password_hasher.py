"""Argon2id adapter compatible with the existing Nest account policy."""

import asyncio
import secrets

from argon2 import PasswordHasher, Type, extract_parameters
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
        # Stored hashes are trusted persistence inputs, never request parameters.
        # Still reject absurd costs/corruption instead of allocating unbounded RAM.
        max_hash_length = 512
        max_memory_cost = 262_144
        max_time_cost = 10
        max_parallelism = 8
        if len(encoded_hash) > max_hash_length:
            return False
        try:
            parameters = extract_parameters(encoded_hash)
            if (
                parameters.type is not Type.ID
                or parameters.memory_cost > max_memory_cost
                or parameters.time_cost > max_time_cost
                or parameters.parallelism > max_parallelism
            ):
                return False
            return self._hasher.verify(encoded_hash, password)
        except (InvalidHashError, VerificationError):
            return False

    async def dummy_verify(self, password: str) -> None:
        if self._dummy_hash is None:
            self._dummy_hash = await self.hash(secrets.token_urlsafe(32))
        await self.verify(password, self._dummy_hash)
