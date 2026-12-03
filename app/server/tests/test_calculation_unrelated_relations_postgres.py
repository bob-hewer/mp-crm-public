"""Large ordinary relations bypass no-work calculation invalidation only."""

from __future__ import annotations

from datetime import UTC, datetime
from decimal import Decimal
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.calculations.engine import MAX_RECORDS
from mp_crm.calculations.errors import CalculationLimitError
from mp_crm.calculations.interpreter import Budget
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.calculations import runtime
from mp_crm.orm.calculations.data_source import CalculationDataSource
from mp_crm.orm.calculations.invalidation import invalidated_records
from mp_crm.orm.relations.tables import relation_table
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.relations.models import RecordReference
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from uuid import UUID

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def seed(
    harness: IdentityHarness, key: str, count: int, values: dict[str, object]
) -> list[UUID]:
    ids = [uuid4() for _ in range(count)]
    registry = await harness.container.get(Registry)
    async with harness.database.engine.begin() as connection:
        definition = await registry.get(connection, key)
        now = datetime.now(UTC)
        await connection.execute(
            identity_table.insert(),
            [
                {
                    "id": item,
                    "object_id": definition.id,
                    "version": 1,
                    "created_at": now,
                    "updated_at": now,
                }
                for item in ids
            ],
        )
        await connection.execute(
            record_table(definition).insert(),
            [{"record_id": item, "name": "Synthetic", **values} for item in ids],
        )
    return ids


def test_thousand_ordinary_targets_with_unrelated_calculations_commit() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = await harness.bootstrap()
        await apply_test_definitions(
            harness,
            [
                scalar_document({"enabled": True, "expression": "quantity * price"}),
                {
                    "formatVersion": 2,
                    "key": "PlainAnchor",
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text", "required": True},
                        "targets": {"type": "relation_many"},
                    },
                    "relations": {
                        "targets": {
                            "kind": "many_to_many",
                            "sourceField": "targets",
                            "target": "PlainTarget",
                            "targetField": "anchors",
                        }
                    },
                },
                {
                    "formatVersion": 2,
                    "key": "PlainTarget",
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text", "required": True},
                        "anchors": {"type": "relation_many"},
                    },
                },
            ],
        )
        ids = await seed(harness, "PlainTarget", MAX_RECORDS, {})
        authorization = await harness.container.get(RecordAuthorization)
        uow = await harness.container.get(IUnitOfWork)

        async def revision() -> str:
            return (await authorization.resolve(actor.id, "PlainAnchor")).model_revision

        model_revision = await uow.execute(revision)
        commands = await harness.container.get(AuthorizedRecordCommands)
        with patch.object(
            runtime,
            "invalidated_records",
            side_effect=AssertionError("No affected output"),
        ) as walk:
            anchor = await commands.create(
                actor.id,
                "PlainAnchor",
                RecordCreate(
                    model_revision, {"name": "Anchor", "targets": list(map(str, ids))}
                ),
            )
            walk.assert_not_called()
        async with harness.database.engine.connect() as connection:
            registry = await harness.container.get(Registry)
            catalogue = await registry.catalogue(connection)
            assert catalogue.nodes
            relation = catalogue.relations.get("PlainAnchor", "targets")
            table = relation_table(relation)
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(table)
                    .where(table.c.source_id == anchor.id)
                )
                == MAX_RECORDS
            )
            versions = (
                (
                    await connection.execute(
                        select(identity_table.c.version).where(
                            identity_table.c.id.in_(ids)
                        )
                    )
                )
                .scalars()
                .all()
            )
            assert versions == [2] * MAX_RECORDS

    run_identity_scenario(scenario)


@pytest.mark.parametrize("parents", [MAX_RECORDS - 1, MAX_RECORDS])
def test_relevant_real_reverse_fanout_keeps_source_in_record_budget(
    parents: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        documents = relation_documents()
        cast("dict[str, object]", documents[1]["fields"])["project"] = {
            "type": "relation_many"
        }
        cast("dict[str, dict[str, object]]", documents[1]["relations"])["project"][
            "kind"
        ] = "many_to_many"
        await apply_test_definitions(harness, documents)
        roots = await seed(harness, "CalcProject", parents, {})
        [child] = await seed(harness, "CalcItem", 1, {"amount": Decimal(1)})
        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            catalogue = await registry.catalogue(connection)
            table = relation_table(catalogue.relations.get("CalcItem", "project"))
            await connection.execute(
                table.insert(),
                [{"source_id": child, "target_id": root} for root in roots],
            )
        sql_uow = await harness.container.get(SqlAlchemyUnitOfWork)

        async def invalidate() -> None:
            catalogue = await registry.catalogue(sql_uow.session)
            source = CalculationDataSource(
                sql_uow.session, catalogue, registry=registry
            )
            reference = RecordReference("CalcItem", child)
            result = await invalidated_records(
                source,
                catalogue,
                frozenset({reference}),
                Budget(),
                changed_fields={reference: frozenset({"amount"})},
            )
            assert len(result) == parents
            assert all(fields == {"total", "paidTotal"} for fields in result.values())

        uow = await harness.container.get(IUnitOfWork)
        if parents == MAX_RECORDS:
            with pytest.raises(CalculationLimitError, match="1000 records"):
                await uow.execute(invalidate)
        else:
            await uow.execute(invalidate)

    run_identity_scenario(scenario)
