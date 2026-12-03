"""SQLAlchemy implementation of the database availability probe."""

from __future__ import annotations

import asyncio
from typing import TYPE_CHECKING

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.core.execution.errors import RuntimeNotReadyError

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.orm.database import Database


class DatabaseProbe:
    """Run a bounded minimal query without exposing connection details."""

    def __init__(
        self,
        database: Database,
        timeout_seconds: float,
        *,
        before_operation: Callable[[AsyncConnection], Awaitable[None]] | None = None,
    ) -> None:
        self._database = database
        self._timeout_seconds = timeout_seconds
        self._before_operation = before_operation

    async def is_available(self) -> bool:
        """Return database availability and suppress infrastructure details."""
        try:
            async with asyncio.timeout(self._timeout_seconds):
                async with self._database.engine.begin() as connection:
                    if self._before_operation is not None:
                        await self._before_operation(connection)
                    await connection.execute(text("SELECT 1"))
        except (TimeoutError, SQLAlchemyError, RuntimeNotReadyError):
            return False
        return True
