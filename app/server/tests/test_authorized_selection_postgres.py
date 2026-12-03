"""Explicit selections retain authorization and order without per-record reads."""

from __future__ import annotations

from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest

from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.records.errors import RecordNotFoundError
from mp_crm.records.reader import RecordReader
from tests.execution_support import OBJECT, setup
from tests.test_calculation_unrelated_relations_postgres import seed
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_selection_batches_preserve_order_and_require_every_record() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, _ = await setup(harness)
        ids = tuple(reversed(await seed(harness, OBJECT, 500, {"quantity": 7})))
        queries = await harness.container.get(AuthorizedRecordQueries)
        reader = await harness.container.get(RecordReader)
        with (
            patch.object(reader, "list", new=AsyncMock(wraps=reader.list)) as listed,
            patch.object(reader, "get", side_effect=AssertionError("Per-record read")),
        ):
            rows = await queries.get_many(actor.id, OBJECT, ids)
        assert tuple(row.id for row in rows) == ids
        assert all(row.values["quantity"] == 7 for row in rows)  # noqa: PLR2004
        batches = [call for call in listed.await_args_list if call.args[0] == OBJECT]
        assert len(batches) == 5  # noqa: PLR2004 - 500 / 100.
        with pytest.raises(RecordNotFoundError):
            await queries.get_many(actor.id, OBJECT, (ids[0], uuid4(), ids[-1]))
        with pytest.raises(AccessDeniedError):
            await queries.get_many(uuid4(), OBJECT, ids)

    run_identity_scenario(scenario)
