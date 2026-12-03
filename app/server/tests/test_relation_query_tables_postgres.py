"""Repeated real preview SQL with fresh DDL graphs versus scoped query tables."""

from __future__ import annotations

import gc
import json
import tracemalloc
from time import perf_counter
from typing import TYPE_CHECKING

import pytest

from mp_crm.orm.query_tables import QueryTables
from mp_crm.orm.relations.tables import relation_table
from tests.test_identity_postgres import run_identity_scenario
from tests.test_relation_descriptor_loading_postgres import DESCRIPTORS
from tests.test_relation_preview_descriptors_postgres import prepare

if TYPE_CHECKING:
    from sqlalchemy import Table

    from mp_crm.relations.models import RelationDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_repeated_preview_descriptors_allocations_and_generation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await prepare(harness)
        outcomes: list[list[object]] = []
        original = QueryTables.relation
        for historical in (True, False):
            created: list[Table] = []

            def traced(
                owner: QueryTables,
                definition: RelationDefinition,
                *,
                historical: bool = historical,
                created: list[Table] = created,
            ) -> Table:
                table = (
                    relation_table(definition)
                    if historical
                    else original(owner, definition)
                )
                if not any(item is table for item in created):
                    created.append(table)
                return table

            async def operation() -> list[object]:
                return [
                    await case.page(key=key) for _ in range(10) for key in DESCRIPTORS
                ]

            gc.collect()
            collections = [item["collections"] for item in gc.get_stats()]
            tracemalloc.start()
            started = perf_counter()
            try:
                with pytest.MonkeyPatch.context() as patch:
                    patch.setattr(QueryTables, "relation", traced)
                    outcomes.append(await case.uow.execute(operation, read=True))
                _, peak = tracemalloc.get_traced_memory()
            finally:
                tracemalloc.stop()
            print(  # noqa: T201 - measured local SQL workload, not a production benchmark
                json.dumps(
                    {
                        "mode": "fresh_ddl" if historical else "query_owner",
                        "queries": 100,
                        "edgeDescriptors": len(created),
                        "peakBytes": peak,
                        "wallMs": round((perf_counter() - started) * 1000, 2),
                        "gcCollections": [
                            item["collections"] - before
                            for item, before in zip(
                                gc.get_stats(), collections, strict=False
                            )
                        ],
                    }
                )
            )
            assert len(created) == (100 if historical else 10)
            if not historical:
                assert all(not table.foreign_keys for table in created)
                assert all(
                    set(table.c.keys()) == {"source_id", "target_id"}
                    for table in created
                )

                async def next_generation(created: list[Table] = created) -> None:
                    graph = await case.registry.relations(case.uow.session)
                    tables = case.registry.query_tables(case.uow.session)
                    first = tables.relation(
                        graph.get("DescriptorAnchor", DESCRIPTORS[0])
                    )
                    assert all(first is not old for old in created)
                    case.registry.invalidate(await case.uow.session.connection())
                    await case.registry.catalogue(case.uow.session)
                    assert case.registry.query_tables(case.uow.session) is not tables

                await case.uow.execute(next_generation)
        assert outcomes[0] == outcomes[1]

    run_identity_scenario(scenario)
