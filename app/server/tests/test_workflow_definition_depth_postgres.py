"""Nested authoring graphs outgrow the depth of a delivery envelope."""

from __future__ import annotations

from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.workflows.administration import WorkflowAdministration
from tests.test_identity_postgres import run_identity_scenario
from tests.test_workflow_calls_postgres import graph

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_nested_loop_definition_round_trip_and_publication() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        user = await harness.bootstrap()
        service = await harness.container.get(WorkflowAdministration)
        nested = graph(
            {
                "id": "result",
                "label": "Result",
                "kind": "end",
                "config": {"result": {"$ref": "item"}},
            }
        )
        for key in ("contacts", "rows"):
            nested = graph(
                {
                    "id": key,
                    "label": key,
                    "kind": "foreach",
                    "config": {"items": ["sample"]},
                    "body": nested,
                }
            )
        draft: dict[str, object] = {
            "name": "Nested",
            "trigger": {"kind": "action"},
            "graph": nested,
        }
        key = uuid4()
        await service.save(user.id, key, 0, "Nested", draft)
        assert (await service.get(user.id, key))["draft"] == draft
        published = await service.publish(user.id, key, 1)
        assert published["publishedVersionId"]

    run_identity_scenario(scenario)
