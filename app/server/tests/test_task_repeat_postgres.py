"""Task repeat acceptance through the record API and the real worker queue."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from zoneinfo import ZoneInfo

import pytest

from mp_crm.workers.host import WorkerHost
from tests.execution_support import next_job
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
TWO_OCCURRENCES = 2
HALF_HOUR_SECONDS = 1800


async def configure(
    records: TaskTestRecords,
    task_id: str,
    rule: dict[str, object] | None,
    token: object = None,
) -> dict[str, object]:
    task = await records.get("Task", task_id)
    response = await records.client.put(
        f"/api/records/Task/{task_id}/repeat",
        headers=records.headers,
        json={
            "modelRevision": task["modelRevision"],
            "expectedVersion": task["version"],
            "token": token,
            "rule": rule,
        },
    )
    assert response.status_code == HTTPStatus.OK, response.text
    return cast("dict[str, object]", response.json())


async def tasks_named(
    records: TaskTestRecords, name: str
) -> dict[str, dict[str, object]]:
    response = await records.client.post(
        "/api/records/Task/query", headers=records.headers, json={"search": name}
    )
    assert response.status_code == HTTPStatus.OK, response.text
    items = cast("list[dict[str, object]]", response.json()["items"])
    return {
        str(item["id"]): cast("dict[str, object]", item["values"]) for item in items
    }


def test_scheduled_repeat_reacts_to_edits_and_keeps_unfinished_occurrence() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        access = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, access.admin_headers)
        worker = await harness.container.get(WorkerHost)
        zone = ZoneInfo("Europe/Moscow")
        # Both edited deadlines are past, and 01:30 local is on the previous UTC date.
        yesterday = datetime.now(zone) - timedelta(days=1)
        due = yesterday.replace(hour=1, minute=30, second=0, microsecond=0).astimezone(
            UTC
        )
        original_due = due - timedelta(minutes=1)
        next_due = due + timedelta(days=2)
        start = due - timedelta(hours=1)
        name = "Repeat scheduled example"
        list_id = await records.create("TaskList", name="Repeat list", isPrivate=True)
        task = await records.create(
            "Task",
            name=name,
            dueAt=original_due.isoformat(),
            startAt=start.isoformat(),
            duration=HALF_HOUR_SECONDS,
            lists=[list_id],
        )
        configured = await configure(
            records,
            task,
            {
                "mode": "scheduled",
                "unit": "day",
                "interval": 2,
                "weekdays": [],
                "timeZone": zone.key,
                "until": next_due.astimezone(zone).date().isoformat(),
            },
        )
        assert configured["canConfigure"] is True
        await records.patch("Task", task, dueAt=due.isoformat())
        # Both deliveries are due. The first token was invalidated by the edit.
        assert (await next_job(worker.once)).status == "succeeded"
        assert list(await tasks_named(records, name)) == [task]
        assert (await next_job(worker.once)).status == "succeeded"
        rows = await tasks_named(records, name)
        assert len(rows) == TWO_OCCURRENCES
        assert rows[task]["completed"] is False
        assert datetime.fromisoformat(str(rows[task]["dueAt"])) == due
        successor_id, successor = next(
            (key, values) for key, values in rows.items() if key != task
        )
        assert datetime.fromisoformat(str(successor["dueAt"])) == next_due
        assert datetime.fromisoformat(str(successor["startAt"])) == start + timedelta(
            days=2
        )
        assert successor["duration"] == HALF_HOUR_SECONDS
        assert successor["completed"] is False
        result = await client.post(
            "/api/records/Task/query",
            headers=records.headers,
            json={"taskWorkspace": {"kind": "list", "listId": list_id}},
        )
        assert result.status_code == HTTPStatus.OK, result.text
        assert {item["id"] for item in result.json()["items"]} == {task, successor_id}
        assert (await worker.once()).status == "idle"

    run_http_scenario(scenario)


def test_completion_repeat_fences_reopen_and_can_be_disabled_on_successor() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        access = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, access.admin_headers)
        worker = await harness.container.get(WorkerHost)
        name = "Repeat completion example"
        task = await records.create("Task", name=name)
        await configure(records, task, {"mode": "after_completion", "timeZone": "UTC"})
        assert (await worker.once()).status == "idle"
        await records.patch("Task", task, completed=True)
        await records.patch("Task", task, completed=False)
        assert (await next_job(worker.once)).status == "succeeded"
        assert list(await tasks_named(records, name)) == [task]
        await records.patch("Task", task, completed=True)
        assert (await next_job(worker.once)).status == "succeeded"
        rows = await tasks_named(records, name)
        assert len(rows) == TWO_OCCURRENCES
        assert rows[task]["completed"] is True
        assert rows[task]["completedAt"] is not None
        successor = next(key for key in rows if key != task)
        assert rows[successor]["completed"] is False
        response = await client.get(
            f"/api/records/Task/{successor}/repeat", headers=records.headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        assert response.json()["rule"]["mode"] == "after_completion"
        assert (await configure(records, successor, None, response.json()["token"]))[
            "rule"
        ] is None
        await records.patch("Task", successor, completed=True)
        assert (await worker.once()).status == "idle"
        assert len(await tasks_named(records, name)) == TWO_OCCURRENCES

    run_http_scenario(scenario)
