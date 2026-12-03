"""Independent and inherited Task planning boundaries through normal HTTP commands."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.records.definitions import parse_definition
from mp_crm.records.registry import Registry
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_context_postgres import context_entity
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def stamp(day: int) -> str:
    return f"2027-04-{day:02d}T12:00:00Z"


@pytest.mark.parametrize("crm", [False, True], ids=["user-list", "crm-list"])
def test_plan_expands_and_parent_edits_shift_or_clip_nested_intervals(
    *, crm: bool
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        if crm:
            async with harness.database.engine.begin() as connection:
                await (await harness.container.get(SchemaApplier)).apply_definitions(
                    connection,
                    [parse_definition(context_entity("Album", enabled=True))],
                )
                owner = str((await Registry().get(connection, "Album")).id)
            album = await records.create("Album", name="First")
            placement: dict[str, object] = {
                "contexts": [{"objectKey": "Album", "recordId": album}]
            }
        else:
            owner = await records.create("TaskList", name="Production")
            placement = {"lists": [owner]}
        url = f"/api/task-planning/lists/{owner}/boards"

        async def toggle(revision: int, *, enabled: bool) -> None:
            saved = await client.put(
                url,
                headers=case.admin_headers,
                json={
                    "expectedRevision": revision,
                    "autoScheduleParents": enabled,
                    "boards": [],
                },
            )
            assert saved.is_success, saved.text

        root = await records.create(
            "Task",
            name="Recording",
            startAt=stamp(10),
            scheduledEndAt=stamp(20),
            **placement,
        )
        child = await records.create(
            "Task",
            name="Setup",
            parent=root,
            startAt=stamp(14),
            scheduledEndAt=stamp(18),
            **placement,
        )
        nested = await records.create(
            "Task",
            name="Microphones",
            parent=child,
            startAt=stamp(15),
            scheduledEndAt=stamp(16),
            **placement,
        )

        async def bounds(task: str) -> tuple[object, object]:
            row = cast("dict[str, object]", (await records.get("Task", task))["values"])
            return row["startAt"], row["scheduledEndAt"]

        async def preview_parent(day: int) -> bool:
            current = await records.get("Task", child)
            response = await client.post(
                f"/api/records/Task/{child}/schedule/preview",
                headers=case.admin_headers,
                json={
                    "expectedVersion": current["version"],
                    "modelRevision": current["modelRevision"],
                    "values": {"scheduledEndAt": stamp(day)},
                },
            )
            assert response.is_success, response.text
            return any(item["id"] == root for item in response.json()["changes"])

        assert await bounds(root) == (stamp(10), stamp(20))
        assert not await preview_parent(21)
        await records.patch("Task", child, scheduledEndAt=stamp(21))
        assert await bounds(root) == (stamp(10), stamp(20))
        await toggle(0, enabled=True)
        assert await bounds(root) == (stamp(10), stamp(20))
        # An independent list keeps its own schedule even while this list opts in.
        other = await records.create("TaskList", name="Independent")
        separate = await records.create("Task", name="Other parent", lists=[other])
        await records.create(
            "Task",
            name="Other child",
            parent=separate,
            lists=[other],
            startAt=stamp(8),
            scheduledEndAt=stamp(24),
        )
        assert await bounds(separate) == (None, None)
        assert await preview_parent(22)
        await records.patch("Task", child, scheduledEndAt=stamp(22))
        assert await bounds(root) == (stamp(10), stamp(22))
        await toggle(1, enabled=False)
        assert not await preview_parent(24)
        await records.patch("Task", child, scheduledEndAt=stamp(24))
        assert await bounds(root) == (stamp(10), stamp(22))
        await records.patch("Task", child, scheduledEndAt=stamp(18))
        await records.patch("Task", root, startAt=stamp(16), scheduledEndAt=stamp(22))
        assert await bounds(child) == (stamp(16), stamp(20))
        assert await bounds(nested) == (stamp(17), stamp(18))
        await records.patch("Task", root, scheduledEndAt=stamp(17))
        assert await bounds(child) == (stamp(16), stamp(17))
        assert await bounds(nested) == (stamp(16), stamp(17))

    run_http_scenario(scenario)


def test_schedule_preview_choices_and_version_fences_roll_back() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        root = await records.create(
            "Task", name="Recording", startAt=stamp(10), scheduledEndAt=stamp(20)
        )
        child = await records.create("Task", name="Setup", parent=root, dueAt=stamp(23))
        row = await records.get("Task", root)
        payload: dict[str, object] = {
            "modelRevision": row["modelRevision"],
            "expectedVersion": row["version"],
            "values": {"dueAt": stamp(18)},
        }
        url = f"/api/records/Task/{root}/schedule"
        preview = await client.post(
            f"{url}/preview", json=payload, headers=case.admin_headers
        )
        assert preview.status_code == HTTPStatus.OK, preview.text
        assert any(
            item["id"] == root and item["label"] == "Recording"
            for item in preview.json()["changes"]
        )
        options = preview.json()["conflicts"][0]["choices"]
        assert {item["key"]: item["after"]["startAt"] for item in options} == {
            "shorten": stamp(10),
            "move": stamp(8),
        }
        assert await records.due(root) is None
        payload.update(
            choice="shorten", expectedVersions=preview.json()["expectedVersions"]
        )
        await records.patch("Task", child, name="Changed since preview")
        stale = await client.post(
            f"{url}/apply", json=payload, headers=case.admin_headers
        )
        assert stale.status_code == HTTPStatus.CONFLICT, stale.text
        assert await records.due(root) is None
        fresh = await client.post(
            f"{url}/preview", json=payload, headers=case.admin_headers
        )
        assert fresh.status_code == HTTPStatus.OK, fresh.text
        payload["expectedVersions"] = fresh.json()["expectedVersions"]
        responses = await asyncio.gather(
            *(
                client.post(f"{url}/apply", json=payload, headers=case.admin_headers)
                for _ in range(2)
            )
        )
        assert sorted(item.status_code for item in responses) == [
            HTTPStatus.OK,
            HTTPStatus.CONFLICT,
        ]
        applied = next(item for item in responses if item.status_code == HTTPStatus.OK)
        saved = applied.json()["record"]
        assert (saved["id"], saved["version"], saved["values"]["dueAt"]) == (
            root,
            (await records.get("Task", root))["version"],
            stamp(18),
        )
        assert await records.due(root) == stamp(18)
        assert await records.due(child) == stamp(18)

    run_http_scenario(scenario)


def test_impossible_group_shift_rolls_back_root_siblings_and_versions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        parent = await records.create(
            "Task", name="Session", startAt=stamp(8), scheduledEndAt=stamp(20)
        )
        free = await records.create(
            "Task",
            name="Setup",
            parent=parent,
            startAt=stamp(9),
            scheduledEndAt=stamp(11),
        )
        fixed = await records.create(
            "Task",
            name="Deliver",
            parent=parent,
            startAt=stamp(12),
            scheduledEndAt=stamp(13),
            dueAt=stamp(14),
        )
        before = [await records.get("Task", i) for i in (parent, free, fixed)]
        payload = {
            "modelRevision": before[0]["modelRevision"],
            "expectedVersion": before[0]["version"],
            "values": {"startAt": stamp(15), "scheduledEndAt": stamp(20)},
        }
        failed = await client.patch(
            f"/api/records/Task/{parent}", json=payload, headers=case.admin_headers
        )
        assert failed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, failed.text
        after = [await records.get("Task", i) for i in (parent, free, fixed)]
        assert [(r["version"], r["values"]) for r in after] == [
            (r["version"], r["values"]) for r in before
        ]

    run_http_scenario(scenario)


def test_autumn_clock_change_moves_each_all_day_sibling_one_local_day() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        parent = await records.create(
            "Task", name="Mix", scheduledEndAt="2027-11-08T00:00:00Z"
        )
        first = await records.create("Task", name="First", parent=parent)
        later = await records.create("Task", name="Later", parent=parent)

        async def patch(task: str, **values: object) -> None:
            row = await records.get("Task", task)
            response = await client.patch(
                f"/api/records/Task/{task}",
                headers=case.admin_headers,
                json={
                    "modelRevision": row["modelRevision"],
                    "expectedVersion": row["version"],
                    "timeZone": "Europe/Berlin",
                    "values": values,
                },
            )
            assert response.status_code == HTTPStatus.OK, response.text

        await patch(
            first,
            startAt="2027-10-31T00:00:00+02:00",
            scheduledEndAt="2027-11-01T00:00:00+01:00",
            allDay=True,
        )
        await patch(
            later,
            startAt="2027-11-04T00:00:00+01:00",
            scheduledEndAt="2027-11-05T00:00:00+01:00",
            allDay=True,
        )
        await patch(
            parent,
            startAt="2027-11-01T00:00:00+01:00",
            scheduledEndAt="2027-11-08T00:00:00Z",
        )
        for task, start, end in (
            (first, "2027-10-31T23:00:00Z", "2027-11-01T23:00:00Z"),
            (later, "2027-11-04T23:00:00Z", "2027-11-05T23:00:00Z"),
        ):
            values = cast(
                "dict[str, object]", (await records.get("Task", task))["values"]
            )
            assert (
                values["startAt"],
                values["scheduledEndAt"],
                values["duration"],
            ) == (start, end, 86400)

    run_http_scenario(scenario)
