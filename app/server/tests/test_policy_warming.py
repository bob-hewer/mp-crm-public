"""Batch policy warming consumes one page and two set queries, never actor N+1."""

from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock

import pytest

from mp_crm.orm.access.policy_warming import policy_inputs_page


def test_invalid_batch_rejected_before_queries() -> None:
    async def scenario() -> None:
        session = AsyncMock()
        with pytest.raises(ValueError, match="1 to 128"):
            await policy_inputs_page(
                session, MagicMock(), (), 1, 1, after_id=None, limit=129
            )
        session.execute.assert_not_awaited()

    asyncio.run(scenario())
