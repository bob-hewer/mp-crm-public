"""Frontier eviction and speculative reads must preserve logical traversal."""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import replace
from datetime import UTC, datetime
from math import ceil
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import event, insert, text

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.engine import (
    FRONTIER_BATCH,
    MAX_RECORDS,
    CalculationEngine,
    Witness,
)
from mp_crm.calculations.errors import CalculationLimitError
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.calculations.interpreter import Budget
from mp_crm.calculations.paths import CalculationPath, resolve_path
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.relations.tables import relation_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import RecordResult
from mp_crm.records.schema import SchemaApplier
from mp_crm.records.storage import identity_table, record_table
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import MemorySource
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from sqlalchemy.engine import ExecutionContext
    from sqlalchemy.ext.asyncio import AsyncSession

    from tests.test_identity_postgres import IdentityHarness


def catalogue_and_path() -> tuple[CalculationCatalogue, CalculationPath]:
    docs: list[dict[str, object]] = []
    for key, field, target in (
        ("FrontRoot", "children", "FrontChild"),
        ("FrontChild", "leaves", "FrontLeaf"),
        ("FrontLeaf", None, None),
    ):
        fields: dict[str, object] = {"name": {"type": "short_text", "required": True}}
        document: dict[str, object] = {
            "formatVersion": 2,
            "key": key,
            "titleField": "name",
            "fields": fields,
        }
        if field:
            fields[field] = {"type": "relation_many"}
            document["relations"] = {
                field: {"kind": "many_to_many", "sourceField": field, "target": target}
            }
        docs.append(document)
    catalogue = CalculationCatalogue([parse_definition(doc) for doc in docs])
    return catalogue, resolve_path(
        catalogue.objects, catalogue.relations, "FrontRoot", "children.leaves.name"
    )


def reference(key: str, number: int) -> RecordReference:
    return RecordReference(key, UUID(int=number))


def row(item: RecordReference) -> RecordResult:
    now = datetime.now(UTC)
    return RecordResult(
        item.object_key,
        item.record_id,
        1,
        now,
        now,
        None,
        {"name": str(item.record_id)},
    )


def test_loading_missing_parent_cannot_evict_current_frontier_membership() -> None:
    catalogue, path = catalogue_and_path()
    root = reference("FrontRoot", 1)
    parents = tuple(reference("FrontChild", number) for number in (1, 2, 3))
    leaves = tuple(reference("FrontLeaf", number) for number in range(1, 998))
    source = MemorySource(
        {item: row(item) for item in (*parents, *leaves)},
        {
            (root, "children"): parents,
            (parents[1], "leaves"): leaves[:498],
            (parents[2], "leaves"): leaves[498:],
        },
    )

    async def scenario() -> None:
        engine = CalculationEngine(catalogue, source)
        await engine.related(parents[1], path.steps[1])
        actual, witnesses = await engine.targets(root, path)
        assert actual == leaves
        assert all(Witness(item, None) in witnesses for item in leaves)

    asyncio.run(scenario())


def test_exhausted_budget_fails_before_new_frontier_io() -> None:
    catalogue, path = catalogue_and_path()
    root, parent = reference("FrontRoot", 1), reference("FrontChild", 1)
    source = MemorySource({parent: row(parent)}, {(root, "children"): (parent,)})

    async def scenario() -> None:
        engine = CalculationEngine(catalogue, source, Budget(remaining=0))
        with pytest.raises(CalculationLimitError, match="budget"):
            await engine.targets(root, path)
        assert source.related_calls == []
        assert source.batches == []

    asyncio.run(scenario())


def test_two_hops_repeated_paths_preserve_missing_archive_budget_and_witnesses() -> (
    None
):
    catalogue, path = catalogue_and_path()
    root = reference("FrontRoot", 1)
    parents = tuple(reference("FrontChild", number) for number in range(1, 5))
    leaves = tuple(reference("FrontLeaf", number) for number in range(1, 5))
    stored = {item: row(item) for item in (*parents[:2], parents[3], *leaves[:3])}
    stored[parents[3]] = replace(stored[parents[3]], deleted_at=datetime.now(UTC))
    stored[leaves[2]] = replace(stored[leaves[2]], deleted_at=datetime.now(UTC))
    source = MemorySource(
        stored,
        {
            (root, "children"): parents,
            (parents[0], "leaves"): (leaves[0], leaves[3]),
            (parents[1], "leaves"): leaves[:3],
        },
    )

    async def scenario() -> None:
        budget = Budget()
        original = budget.remaining
        engine = CalculationEngine(catalogue, source, budget)
        first, witnesses = await engine.targets(root, path)
        assert first == leaves[:2]
        assert witnesses == {
            Witness(root, "children"),
            *(Witness(item, None) for item in (*parents[:2], *leaves[:2])),
            *(Witness(item, "leaves") for item in parents[:2]),
        }
        assert original - budget.remaining == len(parents) + len(leaves) + 1 + len(
            parents[:2]
        )
        edge_calls, batches = len(source.related_calls), len(source.batches)
        second, repeated = await engine.targets(root, path)
        assert (second, repeated) == (first, witnesses)
        assert original - budget.remaining == len(parents) + len(leaves) + 2 * (
            1 + len(parents[:2])
        )
        assert len(source.related_calls) == edge_calls
        assert len(source.batches) == batches

    asyncio.run(scenario())


@pytest.mark.parametrize("count", [MAX_RECORDS, MAX_RECORDS + 1])
def test_wide_root_lookahead_does_not_repeat_uncacheable_memberships(
    count: int,
) -> None:
    catalogue, full_path = catalogue_and_path()
    path = replace(full_path, steps=full_path.steps[:1], target_key="FrontChild")
    roots = tuple(
        reference("FrontRoot", number) for number in range(1, FRONTIER_BATCH + 1)
    )
    children = tuple(reference("FrontChild", number) for number in range(1, count + 1))
    source = MemorySource(
        {item: row(item) for item in children},
        {(item, "children"): children for item in roots},
    )

    async def scenario() -> None:
        engine = CalculationEngine(
            catalogue, source, raw_roots=tuple(row(item) for item in roots)
        )
        if count > MAX_RECORDS:
            with pytest.raises(CalculationLimitError, match="collection"):
                await engine.targets(roots[0], path)
            assert source.related_calls == [(roots[0], "children")]
            assert source.batches == []
        else:
            for root in roots[:2]:
                assert (await engine.targets(root, path))[0] == children
            assert source.related_calls == [(root, "children") for root in roots[:2]]
            assert source.batches == [children]

    asyncio.run(scenario())


async def assert_bounded_plan(session: AsyncSession, table_name: str, sql: str) -> None:
    await session.execute(text("ANALYZE record_identity"))
    await session.execute(text('ANALYZE "' + table_name + '"'))
    plan = await session.scalar(
        text(
            "EXPLAIN (ANALYZE, FORMAT JSON) "
            + re.sub(r"'([0-9a-f-]{36})'", r"'\1'::uuid", sql)
        )
    )
    encoded_plan = json.dumps(plan)
    assert '"Node Type": "Limit"' in encoded_plan
    assert "WindowAgg" not in encoded_plan
    print(encoded_plan)  # noqa: T201 - bounded PostgreSQL plan evidence


@pytest.mark.integration
@pytest.mark.parametrize(
    ("parents", "children"), [(1, 1000), (100, 10), (1000, 1), (1, 4000)]
)
def test_postgres_frontier_shapes_keep_one_thousand_logical_targets(
    parents: int, children: int
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        initial, _ = catalogue_and_path()
        schema = await harness.container.get(SchemaApplier)
        async with harness.database.engine.begin() as connection:
            await schema.apply_definitions(connection, list(initial.definitions))
        runtime = await harness.container.get(ICalculationRuntime)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)

        async def operation() -> None:
            catalogue = await runtime.catalogue()
            path = resolve_path(
                catalogue.objects, catalogue.relations, "FrontRoot", "children.name"
            )
            roots = tuple(RecordReference("FrontRoot", uuid4()) for _ in range(parents))
            targets = tuple(
                RecordReference("FrontChild", uuid4())
                for _ in range(parents * children)
            )
            now = datetime.now(UTC)
            for key, references in (("FrontRoot", roots), ("FrontChild", targets)):
                definition = catalogue.objects[key]
                await raw.session.execute(
                    insert(identity_table),
                    [
                        {
                            "id": item.record_id,
                            "object_id": definition.id,
                            "version": 1,
                            "created_at": now,
                            "updated_at": now,
                        }
                        for item in references
                    ],
                )
                await raw.session.execute(
                    insert(record_table(definition)),
                    [
                        {"record_id": item.record_id, "name": "target"}
                        for item in references
                    ],
                )
            await raw.session.execute(
                insert(relation_table(path.steps[0].relation)),
                [
                    {"source_id": parent.record_id, "target_id": child.record_id}
                    for index, parent in enumerate(roots)
                    for child in targets[index * children : (index + 1) * children]
                ],
            )
            source = CalculationDataSource(raw.session, catalogue)
            engine = CalculationEngine(
                catalogue, source, raw_roots=tuple(row(item) for item in roots)
            )
            statements: list[str] = []
            compiled_sql: list[str] = []

            def observe(
                _connection: object,
                _cursor: object,
                statement: str,
                _parameters: object,
                _context: ExecutionContext,
                _many: object,
            ) -> None:
                statements.append(statement)
                if (
                    "JOIN LATERAL" in statement
                    and _context.compiled is not None
                    and _context.compiled.statement is not None
                ):
                    compiled_sql.append(
                        str(
                            _context.compiled.statement.compile(
                                dialect=harness.database.engine.dialect,
                                compile_kwargs={"literal_binds": True},
                            )
                        )
                    )

            event.listen(
                harness.database.engine.sync_engine, "before_cursor_execute", observe
            )
            try:
                for index, root in enumerate(roots):
                    if children > MAX_RECORDS:
                        with pytest.raises(CalculationLimitError, match="collection"):
                            await engine.targets(root, path)
                        continue
                    actual, witnesses = await engine.targets(root, path)
                    expected = set(targets[index * children : (index + 1) * children])
                    assert set(actual) == expected
                    assert witnesses == {
                        Witness(root, "children"),
                        *(Witness(item, None) for item in expected),
                    }
            finally:
                event.remove(
                    harness.database.engine.sync_engine,
                    "before_cursor_execute",
                    observe,
                )
            edge_sql = [sql for sql in statements if "JOIN LATERAL" in sql]
            expected_batches = 1 + ceil((parents - 1) / FRONTIER_BATCH)
            assert len(edge_sql) == expected_batches
            assert all("LIMIT" in sql and "row_number" not in sql for sql in edge_sql)
            assert len(statements) == expected_batches * (
                1 if children > MAX_RECORDS else 2
            )
            if children > MAX_RECORDS:
                assert (
                    len(
                        (await source.related_many((roots[0],), path.steps[0]))[
                            roots[0]
                        ]
                    )
                    == MAX_RECORDS + 1
                )
            if parents == 1:
                await assert_bounded_plan(
                    raw.session,
                    relation_table(path.steps[0].relation).name,
                    compiled_sql[0],
                )
            print(  # noqa: T201 - A12 SQL evidence
                {
                    "parents": parents,
                    "children": children,
                    "edgeQueries": len(edge_sql),
                    "targetQueries": len(statements) - len(edge_sql),
                }
            )

        await raw.execute(operation)

    run_identity_scenario(scenario)
