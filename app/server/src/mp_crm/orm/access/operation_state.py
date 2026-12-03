"""Invalidate only operation-local access state after authoritative mutations."""

from __future__ import annotations

from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession


ACCESS_GENERATION_KEY = "mp_crm_access_generation"


def invalidate_access_state(executor: AsyncSession | AsyncConnection) -> None:
    executor.info[ACCESS_GENERATION_KEY] = object()
