"""Factory task contexts remain inverse-queryable without generated CRM fields."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from sqlalchemy import select

from mp_crm.orm.relations.tables import relation_query_table
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.registry import Registry
from mp_crm.relations.graph import RelationGraph
from tests.test_identity_postgres import run_identity_scenario
from tests.test_polymorphic_relation_runtime import runtime_documents
from tests.test_polymorphic_runtime_postgres import publish_runtime, typed

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def task_documents() -> list[dict[str, object]]:
    documents = runtime_documents()
    documents[2]["ui"] = {"tasksEnabled": True}
    documents.append(
        {
            "formatVersion": 2,
            "key": "LooseContext",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        }
    )
    return documents


def test_task_context_feature_gate_without_inverse_field() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        case = await publish_runtime(harness, task_documents())
        contact = await case.create("PolyContact", name="Enabled context")
        order = await case.create("PolyOrder", name="Disabled context")
        loose = await case.create("LooseContext", name="Independent context")
        task = await case.create("Task", name="Enabled context")
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            relation = RelationGraph(await registry.all(connection)).get(
                "Task", "contexts"
            )
            assert relation.spec.inverse_generation == "none"
            assert relation.spec.target_endpoints == ()
            assert all(
                relation.spec.inverse_field(key) is None
                for key in ("PolyContact", "PolyOrder", "LooseContext")
            )
        await case.update(task, contexts=[typed(contact)])
        assert await case.value(task, "contexts") == [typed(contact)]
        with pytest.raises(ValueValidationError, match="Enable tasks"):
            await case.update(task, contexts=[typed(order)])
        with pytest.raises(ValueValidationError, match="Enable tasks"):
            await case.update(task, contexts=[typed(loose)])
        assert await case.value(task, "contexts") == [typed(contact)]
        table = relation_query_table(relation)
        async with harness.database.engine.connect() as connection:
            stored = (
                (
                    await connection.execute(
                        select(table.c.target_id).where(table.c.source_id == task.id)
                    )
                )
                .scalars()
                .all()
            )
        assert stored == [contact.id]
        await case.update(task, contexts=[])
        assert await case.value(task, "contexts") == []

    run_identity_scenario(scenario, timeout=90)
