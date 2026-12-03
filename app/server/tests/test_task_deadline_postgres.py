"""Exercise direct and inherited deadlines across Task and private list boundaries."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import UUID

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.orm.relations.tables import relation_table
from mp_crm.records.registry import Registry
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration

OWN = "2027-01-07T09:00:00Z"
EARLY = "2027-01-08T09:00:00Z"
LATE = "2027-01-09T09:00:00Z"


async def seed_legacy_task_parent(
    harness: IdentityHarness, child: str, parent: str
) -> None:
    """Restore a historical cross-workspace parent edge that current commands reject."""
    registry = await harness.container.get(Registry)
    async with harness.database.engine.begin() as connection:
        catalogue = await registry.catalogue(connection)
        table = relation_table(catalogue.relations.get("Task", "parent"))
        await connection.execute(
            table.insert().values(source_id=UUID(child), target_id=UUID(parent))
        )


class TaskTestRecords:
    def __init__(self, client: httpx.AsyncClient, headers: dict[str, str]) -> None:
        self.client = client
        self.headers = headers
        self.revisions: dict[str, str] = {}

    async def _revision(self, object_key: str) -> str:
        if object_key not in self.revisions:
            response = await self.client.get(
                f"/api/metadata/objects/{object_key}", headers=self.headers
            )
            assert response.status_code == HTTPStatus.OK, response.text
            self.revisions[object_key] = str(response.json()["modelRevision"])
        return self.revisions[object_key]

    async def create(self, object_key: str, **values: object) -> str:
        response = await self.client.post(
            f"/api/records/{object_key}",
            headers=self.headers,
            json={"modelRevision": await self._revision(object_key), "values": values},
        )
        assert response.status_code == HTTPStatus.CREATED, response.text
        return str(response.json()["id"])

    async def get(self, object_key: str, record_id: str) -> dict[str, object]:
        response = await self.client.get(
            f"/api/records/{object_key}/{record_id}", headers=self.headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        return cast("dict[str, object]", response.json())

    async def patch(self, object_key: str, record_id: str, **values: object) -> None:
        response = await self.client.patch(
            f"/api/records/{object_key}/{record_id}",
            headers=self.headers,
            json={
                "modelRevision": await self._revision(object_key),
                "expectedVersion": (await self.get(object_key, record_id))["version"],
                "values": values,
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text

    async def due(self, record_id: str) -> object:
        values = cast(
            "dict[str, object]", (await self.get("Task", record_id))["values"]
        )
        return values["dueAt"]

    async def lifecycle(self, record_id: str, command: str, version: object) -> object:
        response = await self.client.post(
            f"/api/records/Task/{record_id}/{command}",
            headers=self.headers,
            json={
                "modelRevision": await self._revision("Task"),
                "expectedVersion": version,
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        return cast("object", response.json()["version"])


def test_explicit_deadline_caps_descendants_and_preserves_empty_deadlines() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        outer = await records.create("Task", name="Campaign", dueAt=EARLY)
        parent = await records.create("Task", name="Recording", parent=outer)
        first = await records.create("Task", name="Venue", parent=parent)
        second = await records.create("Task", name="Brief", parent=parent)
        await asyncio.gather(
            records.patch("Task", first, dueAt=OWN),
            records.patch("Task", second, dueAt=LATE),
        )
        assert await records.due(first) == OWN
        assert await records.due(second) == EARLY
        assert await records.due(parent) is None
        assert await records.due(outer) == EARLY
        await records.patch("Task", outer, dueAt=OWN)
        assert await records.due(second) == OWN
        await records.patch("Task", second, dueAt=None)
        assert await records.due(second) is None
        await records.patch("Task", second, parent=None, dueAt=LATE)
        assert await records.due(second) == LATE
        assert await records.due(outer) == OWN

    run_http_scenario(scenario)


def test_private_subtask_dates_do_not_expand_a_public_parent() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission("Task", "read", "all"))
        await assign_test_role(harness, case)
        owner = TaskTestRecords(client, case.admin_headers)
        other = TaskTestRecords(client, case.member_headers)
        context = await owner.create("TaskList", name="Recording notes", isPrivate=True)
        parent = await owner.create("Task", name="Recording", scheduledEndAt=OWN)
        child = await owner.create(
            "Task", name="Private notes", lists=[context], scheduledEndAt=EARLY
        )
        await owner.patch("Task", child, parent=parent, scheduledEndAt=LATE)
        row = await other.get("Task", parent)
        assert cast("dict[str, object]", row["values"])["scheduledEndAt"] == OWN
        public_child = await owner.create(
            "Task", name="Public", parent=parent, dueAt=LATE
        )
        await owner.patch(
            "Task", parent, lists=[context], dueAt=EARLY, scheduledEndAt=EARLY
        )
        assert await other.due(public_child) == LATE
        assert await owner.due(child) is None
        row = await owner.get("Task", parent)
        assert cast("dict[str, object]", row["values"])["scheduledEndAt"] == EARLY
        denied = await client.get(
            f"/api/records/Task/{parent}", headers=case.member_headers
        )
        assert denied.status_code == HTTPStatus.NOT_FOUND, denied.text

    run_http_scenario(scenario)
