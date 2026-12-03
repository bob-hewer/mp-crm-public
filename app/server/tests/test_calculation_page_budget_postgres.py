"""Page and rebuild roots have independent visit limits with bounded shared IO."""

from __future__ import annotations

from contextlib import nullcontext
from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import insert, select

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.calculations.interpreter import Budget
from mp_crm.calculations.rebuild import ICalculationRebuild
from mp_crm.core.execution.context import ensure_context
from mp_crm.orm.relations.tables import relation_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.reader import RecordReader
from mp_crm.records.storage import identity_table, record_table
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("limited", [False, True])
@pytest.mark.parametrize(("parents", "children"), [(50, 19), (50, 20), (100, 10)])
def test_page_and_real_rebuild_do_not_share_logical_visit_limit(
    parents: int, children: int, *, limited: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        documents = relation_documents()
        fields = cast("dict[str, object]", documents[0]["fields"])
        for key in ("total", "paidTotal", "names"):
            del fields[key]
        fields["virtualCount"] = {
            "type": "rollup",
            "storage": "virtual",
            "config": {"calculation": {"path": "items", "aggregate": "count"}},
        }
        del cast("dict[str, object]", documents[1]["fields"])["projectName"]
        await apply_test_definitions(harness, documents)
        runtime = await harness.container.get(ICalculationRuntime)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        roots = [uuid4() for _ in range(parents)]
        targets = [uuid4() for _ in range(parents * children)]

        async def seed() -> None:
            catalogue = await runtime.catalogue()
            now = datetime.now(UTC)
            for key, ids in (("CalcProject", roots), ("CalcItem", targets)):
                definition = catalogue.objects[key]
                await raw.session.execute(
                    insert(identity_table),
                    [
                        {
                            "id": identity,
                            "object_id": definition.id,
                            "version": 1,
                            "created_at": now,
                            "updated_at": now,
                        }
                        for identity in ids
                    ],
                )
                await raw.session.execute(
                    insert(record_table(definition)),
                    [
                        {"record_id": identity, "name": str(identity)}
                        for identity in ids
                    ],
                )
            await raw.session.execute(
                insert(relation_table(catalogue.relations.get("CalcItem", "project"))),
                [
                    {"source_id": identity, "target_id": roots[index // children]}
                    for index, identity in enumerate(targets)
                ],
            )

        await raw.execute(seed)
        reader = await harness.container.get(RecordReader)
        page = await reader.list("CalcProject", 100, 0)
        assert len(page) == parents
        assert all(row.values["virtualCount"] == children for row in page)
        rebuild = await harness.container.get(ICalculationRebuild)

        async def rebuild_and_verify() -> None:
            payload = await rebuild.prepare("CalcProject", "count")
            batches = 0
            while True:
                result = await rebuild.batch(payload)
                batches += 1
                if result.done:
                    break
                assert result.processed < parents
                payload = result.payload
            assert result.processed == parents
            assert (batches > 1) is limited
            catalogue = await runtime.catalogue()
            table = record_table(catalogue.objects["CalcProject"])
            assert set(
                (await raw.session.execute(select(table.c.count))).scalars()
            ) == {children}

        limit = (
            patch("mp_crm.calculations.engine.Budget", side_effect=lambda: Budget(300))
            if limited
            else nullcontext()
        )
        with ensure_context(), limit:
            await raw.execute(rebuild_and_verify)

    run_identity_scenario(scenario)
