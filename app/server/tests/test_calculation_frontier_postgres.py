"""Real SQL frontier fan-out, independent from timing and process caches."""

from datetime import UTC, datetime
from math import ceil
from uuid import uuid4

import pytest
from sqlalchemy import event

from mp_crm.calculations.engine import CalculationEngine
from mp_crm.calculations.paths import resolve_path
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.models import RecordResult
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import IdentityHarness, run_identity_scenario

pytestmark = pytest.mark.integration


@pytest.mark.parametrize(("parents", "children"), [(1, 1000), (100, 10), (1000, 1)])
def test_sql_frontier_batches_preserve_complete_membership(
    parents: int, children: int
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        await apply_test_definitions(harness, relation_documents())
        registry = await harness.container.get(Registry)
        now = datetime.now(UTC)
        async with harness.database.engine.begin() as connection:
            catalogue = await registry.catalogue(connection)
            project, item = (
                catalogue.objects["CalcProject"],
                catalogue.objects["CalcItem"],
            )
            roots = [RecordReference(project.key, uuid4()) for _ in range(parents)]
            targets = [
                RecordReference(item.key, uuid4()) for _ in range(parents * children)
            ]
            await connection.execute(
                identity_table.insert(),
                [
                    {
                        "id": reference.record_id,
                        "object_id": definition.id,
                        "version": 1,
                        "created_at": now,
                        "updated_at": now,
                    }
                    for definition, references in ((project, roots), (item, targets))
                    for reference in references
                ],
            )
            for definition, references in ((project, roots), (item, targets)):
                await connection.execute(
                    record_table(definition).insert(),
                    [
                        {"record_id": reference.record_id, "name": "Fixture"}
                        for reference in references
                    ],
                )
            table = relation_table(catalogue.relations.get("CalcItem", "project"))
            await connection.execute(
                table.insert(),
                [
                    {
                        "source_id": target.record_id,
                        "target_id": roots[index // children].record_id,
                    }
                    for index, target in enumerate(targets)
                ],
            )
            source = CalculationDataSource(connection, catalogue)
            raw_roots = [
                RecordResult(
                    project.key, root.record_id, 1, now, now, None, {"name": "Fixture"}
                )
                for root in roots
            ]
            engine = CalculationEngine(catalogue, source, raw_roots=raw_roots)
            path = resolve_path(
                catalogue.objects, catalogue.relations, project.key, "items.name"
            )
            sql: list[str] = []

            def executed(
                _connection: object,
                _cursor: object,
                statement: str,
                _parameters: object,
                _context: object,
                _many: object,
            ) -> None:
                sql.append(statement)

            event.listen(
                harness.database.engine.sync_engine, "before_cursor_execute", executed
            )
            try:
                for index, root in enumerate(roots):
                    actual, _ = await engine.targets(root, path)
                    assert set(actual) == set(
                        targets[index * children : (index + 1) * children]
                    )
            finally:
                event.remove(
                    harness.database.engine.sync_engine,
                    "before_cursor_execute",
                    executed,
                )
            expected_batches = 1 + ceil((parents - 1) / 32)
            assert len(sql) == 2 * expected_batches
            assert (
                sum("JOIN LATERAL" in statement for statement in sql)
                == expected_batches
            )
            # Missing parents remain explicit empty coverage; archive is current.
            await connection.execute(
                identity_table.update()
                .where(identity_table.c.id == targets[0].record_id)
                .values(deleted_at=now)
            )
            missing = RecordReference(project.key, uuid4())
            refreshed = await source.related_many((roots[0], missing), path.steps[0])
            assert len(refreshed[roots[0]]) == children - 1
            assert refreshed[missing] == ()

    run_identity_scenario(scenario)
