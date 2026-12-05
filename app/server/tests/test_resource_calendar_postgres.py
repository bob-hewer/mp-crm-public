"""Exercise resource capacity through the public API against PostgreSQL."""

from __future__ import annotations

import asyncio
import base64
import json
from dataclasses import replace
from datetime import datetime
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest

from mp_crm.core.access.models import Permission
from mp_crm.core.access.resource_reservations import Reservations
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.backup_archive import (
    decode_archive,
    decode_archive_with_identities,
    encode_archive,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.resource_examples import FACTORY_RESOURCE_SECTIONS
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.records.definitions import parse_definition
from mp_crm.records.reader import RecordReader
from mp_crm.records.schema import SchemaApplier
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_task_context_postgres import context_entity
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
START = "2027-01-07T09:00:00Z"
END = "2027-01-07T10:00:00Z"
ROOT = "/api/task-planning"


def test_last_space_and_independent_slots() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        section = await records.create(
            "ResourceSection", name="Studio", kind="equipment"
        )
        target = await records.create(
            "PlanningResource", name="Microphone", section=section, capacity=4
        )
        catalog = await client.get(f"{ROOT}/resources", headers=case.admin_headers)
        assert catalog.status_code == HTTPStatus.OK, catalog.text
        resource = next(r for r in catalog.json()["targets"] if r["id"] == target)
        assert not resource["showInCalendar"]

        def payload(q: int) -> dict[str, object]:
            return {
                "standalone": True,
                "title": "Sound check",
                "startAt": START,
                "endAt": END,
                "allocations": [
                    {"targetId": target, "quantity": q, "startAt": START, "endAt": END}
                ],
                "modelRevisions": catalog.json()["modelRevisions"],
                "expectedVersions": {target: resource["version"]},
            }

        async def reserve(q: int) -> httpx.Response:
            return await client.post(
                f"{ROOT}/reservations", headers=case.admin_headers, json=payload(q)
            )

        first = await reserve(3)
        assert first.status_code == HTTPStatus.OK, first.text
        race = await asyncio.gather(reserve(1), reserve(1))
        assert sorted(r.status_code for r in race) == [200, 409], [
            (r.status_code, r.text) for r in race
        ]
        hidden_load = await client.post(
            f"{ROOT}/resource-calendar/query",
            headers=case.admin_headers,
            json={"startAt": START, "endAt": END, "targetIds": [target]},
        )
        assert hidden_load.status_code == HTTPStatus.OK, hidden_load.text
        assert (
            sum(s["quantity"] for s in hidden_load.json()["slots"])
            == resource["capacity"]
        )
        assert (await reserve(2)).status_code == HTTPStatus.CONFLICT
        query = await client.post(
            f"{ROOT}/availability",
            headers=case.admin_headers,
            json={
                "startAt": START,
                "endAt": "2027-01-07T11:00:00Z",
                "durationSeconds": 3600,
                "requirements": [{"targetId": target, "quantity": 4}],
            },
        )
        assert query.status_code == HTTPStatus.OK, query.text
        assert query.json()["intervals"] == [
            {
                "startAt": "2027-01-07T10:00:00+00:00",
                "endAt": "2027-01-07T11:00:00+00:00",
            }
        ]

    run_http_scenario(scenario)


def test_shared_person_hours_privacy_and_task_projection() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        catalog = await client.get(f"{ROOT}/resources", headers=case.admin_headers)
        assert catalog.status_code == HTTPStatus.OK, catalog.text
        assert {s["name"] for s in catalog.json()["sections"]} >= {
            "Помещения",
            "Сотрудники",
            "Оборудование",
        }
        section = next(
            s["id"] for s in catalog.json()["sections"] if s["kind"] == "person"
        )
        contact = await records.create("Contact", name="Session musician")
        url = f"/api/iam/users/{case.member_id}/contact"
        data = await client.get(url, headers=case.admin_headers)
        assert data.status_code == HTTPStatus.OK, data.text
        linked = await client.put(
            url, headers=case.admin_headers, json={**data.json(), "contactId": contact}
        )
        assert linked.status_code == HTTPStatus.OK, linked.text

        async def user_role(name: str) -> str:
            return await records.create(
                "Performer",
                name=name,
                contact=contact,
                section=section,
                timeZone="Europe/Berlin",
                workingHours=["4 10:00-11:00"],
            )

        primary = await user_role("Guitar")
        secondary = await user_role("Vocals")
        catalog = (
            await client.get(f"{ROOT}/resources", headers=case.admin_headers)
        ).json()
        versions = {r["id"]: r["version"] for r in catalog["targets"]}
        assert next(r["canAssign"] for r in catalog["targets"] if r["id"] == primary)
        task = await records.create(
            "Task",
            name="Song",
            dueAt="2027-01-09T00:00:00Z",
            assignee=str(case.admin_id),
        )
        version = (await records.get("Task", task))["version"]

        def payload(target: str, *, task_id: str | None = None) -> dict[str, object]:
            versions_for_request = {target: versions[target]}
            if task_id:
                versions_for_request[task_id] = version
            return {
                "standalone": False,
                "title": "Rehearse",
                "startAt": START,
                "endAt": END,
                "taskId": task_id,
                "allocations": [
                    {"targetId": target, "startAt": START, "endAt": END, "quantity": 1}
                ],
                "modelRevisions": catalog["modelRevisions"],
                "expectedVersions": versions_for_request,
            }

        booking = await client.post(
            f"{ROOT}/reservations",
            headers=case.admin_headers,
            json={**payload(primary, task_id=task), "responsiblePerformerId": primary},
        )
        assert booking.status_code == HTTPStatus.OK, booking.text
        result = booking.json()
        assert (
            await client.post(
                f"{ROOT}/reservations",
                headers=case.admin_headers,
                json=payload(secondary),
            )
        ).status_code == HTTPStatus.CONFLICT
        calendar = await client.post(
            f"{ROOT}/resource-calendar/query",
            headers=case.admin_headers,
            json={"startAt": START, "endAt": END, "targetIds": [secondary]},
        )
        assert calendar.status_code == HTTPStatus.OK, calendar.text
        assert set(calendar.json()["slots"][0]) == {
            "targetId",
            "quantity",
            "busy",
            "startAt",
            "endAt",
        }
        listed = await client.get(
            f"{ROOT}/tasks/{task}/reservations", headers=case.admin_headers
        )
        assert listed.status_code == HTTPStatus.OK, listed.text
        assert listed.json()["reservations"][0]["id"] == result["id"]
        after = (
            await client.get(f"/api/records/Task/{task}", headers=case.admin_headers)
        ).json()["values"]
        assert after["startAt"] == START
        assert after["scheduledEndAt"] == END
        await records.patch("Task", task, assignee=str(case.admin_id))
        current = await client.get(
            f"{ROOT}/reservations/{result['id']}", headers=case.admin_headers
        )
        assert current.status_code == HTTPStatus.OK, current.text
        assert current.json()["version"] > result["version"]
        result = current.json()
        dropped = await client.request(
            "DELETE",
            f"{ROOT}/reservations/{result['id']}",
            headers=case.admin_headers,
            json={
                "modelRevisions": catalog["modelRevisions"],
                "expectedVersions": result["expectedVersions"],
            },
        )
        assert dropped.status_code == HTTPStatus.OK, dropped.text
        after = (
            await client.get(f"/api/records/Task/{task}", headers=case.admin_headers)
        ).json()["values"]
        assert after["startAt"] is None
        assert after["scheduledEndAt"] is None
        assert after["dueAt"] == "2027-01-09T00:00:00Z"

    run_http_scenario(scenario)


def test_calendar_actor_without_task_rights_sees_only_occupied_time() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("$admin.tasks", "read", "all"),
            Permission("ResourceSection", "read", "all"),
            Permission("PlanningResource", "read", "all"),
            Permission("Booking", "read", "all"),
            Permission("Occupancy", "read", "all"),
        )
        await assign_test_role(harness, case)
        records = TaskTestRecords(client, case.admin_headers)
        catalog = (
            await client.get(f"{ROOT}/resources", headers=case.admin_headers)
        ).json()
        section = next(s["id"] for s in catalog["sections"] if s["kind"] == "place")
        resource = await records.create(
            "PlanningResource", name="Room", section=section
        )
        listing = await records.create(
            "TaskList", name="Secret", isPrivate=True, bookingEnabled=True
        )
        task = await records.create("Task", name="Secret song", lists=[listing])
        version = (await records.get("Task", task))["version"]
        target = (await records.get("PlanningResource", resource))["version"]
        alloc = {"targetId": resource, "startAt": START, "endAt": END, "quantity": 1}
        payload = {
            "standalone": False,
            "taskId": task,
            "title": "Confidential",
            "startAt": START,
            "endAt": END,
            "allocations": [alloc],
            "modelRevisions": catalog["modelRevisions"],
            "expectedVersions": {task: version, resource: target},
        }
        response = await client.post(
            f"{ROOT}/reservations", headers=case.admin_headers, json=payload
        )
        assert response.status_code == HTTPStatus.OK, response.text
        identifier = response.json()["id"]
        allocation = response.json()["allocations"][0]["id"]
        result = await client.post(
            f"{ROOT}/resource-calendar/query",
            headers=case.member_headers,
            json={"startAt": START, "endAt": END, "targetIds": [resource]},
        )
        assert result.status_code == HTTPStatus.OK, result.text
        slot = result.json()["slots"][0]
        assert set(slot) == {"targetId", "quantity", "busy", "startAt", "endAt"}
        assert slot["busy"] is True
        for key, i in (("Booking", identifier), ("Occupancy", allocation)):
            hidden = await client.get(
                f"/api/records/{key}/{i}", headers=case.member_headers
            )
            assert hidden.status_code in {HTTPStatus.FORBIDDEN, HTTPStatus.NOT_FOUND}, (
                hidden.text
            )
        bypass = await client.patch(
            f"/api/records/Booking/{identifier}",
            headers=case.admin_headers,
            json={
                "expectedVersion": 1,
                "modelRevision": catalog["modelRevisions"]["Booking"],
                "values": {"name": "Bypass"},
            },
        )
        assert bypass.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, bypass.text

    run_http_scenario(scenario)


def test_new_resource_grants_and_explicit_whitelists() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("$admin.tasks", "read", "all"),
            Permission("ResourceSection", "read", "all"),
            Permission("PlanningResource", "read", "all"),
            Permission("PlanningResource", "update", "all"),
            Permission("PlanningResource", "update", "denied", "managers"),
        )
        await assign_test_role(harness, case)
        records = TaskTestRecords(client, case.admin_headers)
        catalog = await client.get(f"{ROOT}/resources", headers=case.admin_headers)
        section = next(
            s["id"] for s in catalog.json()["sections"] if s["kind"] == "place"
        )
        public = await records.create(
            "PlanningResource", name="Shared", section=section
        )
        limited = await records.create(
            "PlanningResource",
            name="Limited",
            section=section,
            bookingUsers=[str(case.admin_id)],
        )

        async def grants() -> dict[str, tuple[bool, bool]]:
            response = await client.get(
                f"{ROOT}/resources", headers=case.member_headers
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return {
                r["id"]: (r["canReserve"], r["canManage"])
                for r in response.json()["targets"]
            }

        assert (await grants())[public] == (True, False)
        assert (await grants())[limited] == (False, False)
        current = await records.get("PlanningResource", limited)
        denied = await client.patch(
            f"/api/records/PlanningResource/{limited}",
            headers=case.member_headers,
            json={
                "modelRevision": current["modelRevision"],
                "expectedVersion": current["version"],
                "values": {"allManagers": True},
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        await records.patch("PlanningResource", limited, allManagers=True)
        assert (await grants())[limited] == (True, True)
        await records.patch("PlanningResource", limited, allManagers=False)
        assert (await grants())[limited] == (False, False)
        await records.patch("PlanningResource", public, allBookingUsers=False)
        assert (await grants())[public] == (False, False)

    run_http_scenario(scenario)


def test_dispatcher_role_per_resource_and_grouped_partial_sessions() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(
            harness,
            case,
            Permission("$admin.tasks", "read", "all"),
            Permission("ResourceSection", "read", "all"),
            Permission("PlanningResource", "read", "all"),
            Permission("Task", "read", "all"),
        )
        await assign_test_role(harness, case)
        records = TaskTestRecords(client, case.admin_headers)
        catalog = (
            await client.get(f"{ROOT}/resources", headers=case.admin_headers)
        ).json()
        section = next(s["id"] for s in catalog["sections"] if s["kind"] == "place")
        resource = await records.create(
            "PlanningResource",
            name="Studio 1",
            section=section,
            bookingUsers=[str(case.member_id)],
        )
        task = await records.create("Task", name="Record")

        async def create(start: str, end: str, partial_end: str) -> dict[str, object]:
            version = (await records.get("Task", task))["version"]
            target = (await records.get("PlanningResource", resource))["version"]
            alloc = {
                "targetId": resource,
                "startAt": start,
                "endAt": partial_end,
                "quantity": 1,
            }
            payload = {
                "standalone": False,
                "taskId": task,
                "title": "Session",
                "startAt": start,
                "endAt": end,
                "allocations": [alloc],
                "modelRevisions": catalog["modelRevisions"],
                "expectedVersions": {task: version, resource: target},
            }
            response = await client.post(
                f"{ROOT}/reservations", headers=case.member_headers, json=payload
            )
            assert response.status_code == HTTPStatus.OK, response.text
            return response.json()

        first = await create(START, END, "2027-01-07T09:20:00Z")
        assert first["canEdit"] is False
        second = await create(
            "2027-01-08T10:00:00Z", "2027-01-08T12:00:00Z", "2027-01-08T11:00:00Z"
        )
        after = (
            await client.get(f"/api/records/Task/{task}", headers=case.admin_headers)
        ).json()["values"]
        assert after["startAt"] == START
        assert after["scheduledEndAt"] == "2027-01-08T12:00:00Z"
        denied = await client.request(
            "DELETE",
            f"{ROOT}/reservations/{second['id']}",
            headers=case.member_headers,
            json={
                "expectedVersions": second["expectedVersions"],
                "modelRevisions": catalog["modelRevisions"],
            },
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN, denied.text
        await records.patch(
            "PlanningResource", resource, managers=[str(case.member_id)]
        )
        fresh = await client.get(
            f"{ROOT}/reservations/{second['id']}", headers=case.member_headers
        )
        assert fresh.status_code == HTTPStatus.OK, fresh.text
        assert fresh.json()["canEdit"] is True
        removed = await client.request(
            "DELETE",
            f"{ROOT}/reservations/{second['id']}",
            headers=case.member_headers,
            json={
                "expectedVersions": fresh.json()["expectedVersions"],
                "modelRevisions": catalog["modelRevisions"],
            },
        )
        assert removed.status_code == HTTPStatus.OK, removed.text
        after = (
            await client.get(f"/api/records/Task/{task}", headers=case.admin_headers)
        ).json()["values"]
        assert after["scheduledEndAt"] == END

    run_http_scenario(scenario)


def test_board_booking_lifecycle_and_capacity_rollback() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        section = await records.create("ResourceSection", name="Rooms", kind="place")
        targets = [
            await records.create(
                "PlanningResource", name=n, section=section, capacity=1
            )
            for n in ("A", "B")
        ]
        owner = await records.create("TaskList", name="Recordings")
        board = str(uuid4())
        saved = await client.put(
            f"{ROOT}/lists/{owner}/boards",
            headers=headers,
            json={
                "expectedRevision": 0,
                "listResourceIds": targets,
                "boards": [
                    {
                        "id": board,
                        "key": "sessions",
                        "name": "Sessions",
                        "allowedTypeIds": ["task"],
                        "autoResourceIds": targets,
                    }
                ],
            },
        )
        assert saved.is_success, saved.text

        async def place(task: str, **inputs: object) -> httpx.Response:
            row = await records.get("Task", task)
            return await client.post(
                f"/api/records/Task/{task}/distribute",
                headers=headers,
                json={
                    "listId": owner,
                    "boardId": board,
                    "expectedVersion": row["version"],
                    "modelRevision": row["modelRevision"],
                    "inputs": inputs,
                },
            )

        async def sessions(task: str) -> list[dict[str, object]]:
            got = await client.get(f"{ROOT}/tasks/{task}/reservations", headers=headers)
            assert got.is_success, got.text
            return got.json()["reservations"]

        first, second = [
            await records.create("Task", name=n, lists=[owner])
            for n in ("First", "Second")
        ]
        moved = await place(first, startAt=START, scheduledEndAt=END)
        assert moved.is_success, moved.text
        allocations = cast(
            "list[dict[str, str]]", (await sessions(first))[0]["allocations"]
        )
        assert {a["targetId"] for a in allocations} == set(targets)
        await _check_board_booking_without_task_title(
            harness, case.admin_id, UUID(first), board, sessions
        )
        await check_booked_interval_availability(client, headers, targets, first)
        conflict = await place(second, startAt=START, scheduledEndAt=END)
        assert conflict.status_code == HTTPStatus.CONFLICT, conflict.text
        assert conflict.json()["error"]["code"] == "BOARD_BOOKING_CONFLICT", (
            conflict.text
        )
        assert not cast(
            "dict[str, object]", (await records.get("Task", second))["values"]
        )["boardId"]
        assert not await sessions(second)
        clear = await place(second, startAt=None, scheduledEndAt=None, allDay=False)
        assert clear.is_success, clear.text
        backlog = await client.post(
            f"{ROOT}/resource-backlog",
            headers=headers,
            json={"targetIds": [targets[0]]},
        )
        assert backlog.is_success, backlog.text
        assert second in {row["id"] for row in backlog.json()["tasks"]}
        await records.patch(
            "Task", first, startAt=None, scheduledEndAt=None, allDay=False
        )
        assert not await sessions(first)
        await records.patch("Task", second, startAt=START, scheduledEndAt=END)
        assert len(await sessions(second)) == 1
        await records.patch(
            "Task",
            second,
            startAt="2027-01-08T09:00:00Z",
            scheduledEndAt="2027-01-08T10:00:00Z",
        )
        extra = await check_managed_and_manual_bookings(
            records, first, targets, section
        )
        # Existing manual sessions may predate the board resource configuration.
        settings = saved.json()
        settings["boards"][0]["autoResourceIds"] = [extra]
        configured = await client.put(
            f"{ROOT}/lists/{owner}/boards",
            headers=headers,
            json={
                "expectedRevision": settings["revision"],
                "listResourceIds": [*targets, extra],
                "boards": settings["boards"],
            },
        )
        assert configured.is_success, configured.text
        existing = await sessions(first)
        conflict = await place(first, startAt=START, scheduledEndAt=END)
        assert conflict.status_code == HTTPStatus.CONFLICT, conflict.text
        assert await sessions(first) == existing
        backlog = await client.post(
            f"{ROOT}/resource-backlog", headers=headers, json={"targetIds": [extra]}
        )
        assert first not in {row["id"] for row in backlog.json()["tasks"]}

    run_http_scenario(scenario, timeout=90)


async def _check_board_booking_without_task_title(
    harness: IdentityHarness,
    actor: UUID,
    record_id: UUID,
    board: str,
    sessions: Callable[[str], Awaitable[list[dict[str, object]]]],
) -> None:
    assert (await sessions(str(record_id)))[0]["title"] == "First"
    preferences = await harness.container.get(UserPreferences)
    preferred = await preferences.get(actor)
    await preferences.replace(actor, preferred.version, {"language": "en"})
    reader = await harness.container.get(RecordReader)
    task = await reader.get("Task", record_id)
    without_title = replace(
        task, values={key: value for key, value in task.values.items() if key != "name"}
    )
    reservations = await harness.container.get(Reservations)
    uow = await harness.container.get(IUnitOfWork)
    await uow.execute(lambda: reservations.sync_board(actor, without_title, board))
    assert (await sessions(str(record_id)))[0]["title"] == "Booking"
    assert (await reader.get("Task", record_id)).values["name"] == "First"


async def check_booked_interval_availability(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    targets: list[str],
    task: str,
) -> None:
    availability = await client.post(
        f"{ROOT}/availability",
        headers=headers,
        json={
            "startAt": START,
            "endAt": END,
            "durationSeconds": 1,
            "includeRescheduling": True,
            "requirements": [{"targetId": target, "quantity": 1} for target in targets],
        },
    )
    assert availability.is_success, availability.text
    assert not availability.json()["intervals"]
    assert len(availability.json()["rescheduling"][task]) == 1


async def check_managed_and_manual_bookings(
    records: TaskTestRecords,
    first: str,
    targets: list[str],
    section: str,
) -> str:
    client, headers = records.client, records.headers
    catalog = (await client.get(f"{ROOT}/resources", headers=headers)).json()

    async def reserve(
        target: str, version: int, start: str = START, end: str = END
    ) -> httpx.Response:
        return await client.post(
            f"{ROOT}/reservations",
            headers=headers,
            json={
                "taskId": first,
                "standalone": True,
                "title": "First session",
                "startAt": start,
                "endAt": end,
                "allocations": [{"targetId": target, "startAt": start, "endAt": end}],
                "modelRevisions": catalog["modelRevisions"],
                "expectedVersions": {
                    first: version,
                    target: next(
                        t["version"] for t in catalog["targets"] if t["id"] == target
                    ),
                },
            },
        )

    task_version = cast("int", (await records.get("Task", first))["version"])
    race = await asyncio.gather(*(reserve(t, task_version) for t in targets))
    assert sorted(r.status_code for r in race) == [200, 409], [r.text for r in race]
    managed = next(r.json() for r in race if r.is_success)
    assert {r["targetId"] for r in managed["allocations"]} == set(targets)
    later_start, later_end = "2027-01-09T10:00:00Z", "2027-01-09T12:00:00Z"
    duplicate = await reserve(
        targets[0], managed["expectedVersions"][first], later_start, later_end
    )
    assert duplicate.status_code == HTTPStatus.CONFLICT, duplicate.text
    extra = await records.create(
        "PlanningResource", name="Mic", section=section, capacity=2
    )
    catalog = (await client.get(f"{ROOT}/resources", headers=headers)).json()
    manual_ids: set[str] = set()
    for _ in range(2):
        manual = await reserve(
            extra, managed["expectedVersions"][first], later_start, later_end
        )
        assert manual.is_success, manual.text
        assert manual.json()["standalone"] is True
        manual_ids.add(manual.json()["id"])
    sessions = await client.get(f"{ROOT}/tasks/{first}/reservations", headers=headers)
    assert {s["id"] for s in sessions.json()["reservations"]} == manual_ids | {
        managed["id"]
    }
    assert (
        cast("dict[str, object]", (await records.get("Task", first))["values"])[
            "scheduledEndAt"
        ]
        == END
    )
    changed = await client.put(
        f"{ROOT}/reservations/{managed['id']}",
        headers=headers,
        json={
            **{
                k: managed[k]
                for k in (
                    "title",
                    "standalone",
                    "taskId",
                    "expectedVersions",
                    "modelRevisions",
                )
            },
            "startAt": later_start,
            "endAt": later_end,
            "allocations": [
                {"targetId": targets[0], "startAt": later_start, "endAt": later_end}
            ],
        },
    )
    assert changed.is_success, changed.text
    assert all(
        datetime.fromisoformat(a["startAt"]) == datetime.fromisoformat(later_start)
        and datetime.fromisoformat(a["endAt"]) == datetime.fromisoformat(later_end)
        for a in changed.json()["allocations"]
    )
    assert (
        cast("dict[str, object]", (await records.get("Task", first))["values"])[
            "scheduledEndAt"
        ]
        == later_end
    )
    await records.patch("Task", first, startAt=None, scheduledEndAt=None, allDay=False)
    sessions = await client.get(f"{ROOT}/tasks/{first}/reservations", headers=headers)
    assert {s["id"] for s in sessions.json()["reservations"]} == manual_ids
    backlog = await client.post(
        f"{ROOT}/resource-backlog",
        headers=headers,
        json={"targetIds": [targets[0]]},
    )
    assert first in {row["id"] for row in backlog.json()["tasks"]}
    return extra


@pytest.mark.parametrize("crm", [False, True])
def test_create_task_on_board_from_reservation(*, crm: bool) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        if crm:
            applier = await harness.container.get(SchemaApplier)
            async with harness.database.engine.begin() as connection:
                await applier.apply_definitions(
                    connection,
                    [parse_definition(context_entity("Project", enabled=True))],
                )
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        records = TaskTestRecords(client, headers)
        if crm:
            project = await records.create("Project", name="Album")
            owner = (
                await client.get("/api/metadata/objects/Project", headers=headers)
            ).json()["objectId"]
            destination = {"context": {"objectKey": "Project", "recordId": project}}
        else:
            owner = await records.create(
                "TaskList", name="Sessions", bookingEnabled=True
            )
            destination = {"listId": owner}
        section = await records.create("ResourceSection", name="Rooms", kind="place")
        room, mic = [
            await records.create("PlanningResource", name=n, section=section)
            for n in ("Studio", "Mic")
        ]
        board = str(uuid4())
        cfg = await client.put(
            f"{ROOT}/lists/{owner}/boards",
            headers=headers,
            json={
                "expectedRevision": 0,
                "listResourceIds": [room],
                "boards": [
                    {
                        "id": board,
                        "name": "Recording",
                        "key": "recording",
                        "allowedTypeIds": ["task"],
                        "autoResourceIds": [room],
                    }
                ],
            },
        )
        assert cfg.is_success, cfg.text
        catalog = (await client.get(f"{ROOT}/resources", headers=headers)).json()
        draft = {"name": "Sound check", **destination, "boardId": board}
        body = {
            "newTask": draft,
            "standalone": True,
            "title": "Reservation",
            "startAt": START,
            "endAt": END,
            "allocations": [{"targetId": mic, "startAt": START, "endAt": END}],
            "expectedVersions": {
                mic: (await records.get("PlanningResource", mic))["version"]
            },
            "modelRevisions": catalog["modelRevisions"],
        }
        invalid = await client.post(
            f"{ROOT}/reservations",
            headers=headers,
            json={**body, "newTask": {**draft, "boardId": str(uuid4())}},
        )
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, invalid.text
        saved = await client.post(f"{ROOT}/reservations", headers=headers, json=body)
        assert saved.is_success, saved.text
        task_id = saved.json()["taskId"]
        task = cast("dict[str, object]", (await records.get("Task", task_id))["values"])
        assert (task["boardId"], task["stageId"], task["typeId"]) == (
            board,
            cfg.json()["boards"][0]["defaultStageId"],
            "task",
        )
        assert (task["startAt"], task["scheduledEndAt"]) == (START, END)
        sessions = await client.get(
            f"{ROOT}/tasks/{task_id}/reservations", headers=headers
        )
        assert [s["id"] for s in sessions.json()["reservations"]] == [
            saved.json()["id"]
        ]
        assert {a["targetId"] for a in saved.json()["allocations"]} == {room, mic}
        busy = await client.post(f"{ROOT}/reservations", headers=headers, json=body)
        assert busy.status_code == HTTPStatus.CONFLICT, busy.text
        matches = await client.post(
            "/api/records/Task/query",
            headers=headers,
            json={"filters": [{"field": "name", "op": "eq", "value": "Sound check"}]},
        )
        assert matches.is_success, matches.text
        assert [r["id"] for r in matches.json()["items"]] == [task_id]

    run_http_scenario(scenario)


async def _calendar_backup_headers(
    client: httpx.AsyncClient, harness: IdentityHarness
) -> dict[str, str]:
    csrf, actor = await login_client(client)
    actor_id = UUID(actor.id)
    configuration = await harness.container.get(ConfigurationAdministration)
    bundle = cast("dict[str, object]", (await configuration.export(actor_id))["bundle"])
    entity = next(
        row
        for row in cast("list[dict[str, object]]", bundle["entities"])
        if row["key"] == "TaskList"
    )
    fields = cast("dict[str, object]", entity["fields"])
    fields["scheduleNotes"] = {"type": "rich_text"}
    added = frozenset({("TaskList", "scheduleNotes")})
    check = await configuration.preview(actor_id, bundle, added_fields=added)
    await configuration.publish(
        actor_id,
        bundle,
        expected_revision=str(check["baseRevision"]),
        expected_source_digest=str(check["sourceDigest"]),
        added_fields=added,
    )
    return {"X-CSRF-Token": csrf}


def test_archive_keeps_board_managed_reservation_in_an_independent_calendar() -> None:  # noqa: PLR0915 - independent calendars.
    base = "/api/admin/backup"
    selection = [
        "settings",
        "collaboration",
        "records:Task",
        "records:TaskList",
        "records:ResourceSection",
        "records:PlanningResource",
        "records:Booking",
        "records:Occupancy",
    ]
    archive = ""
    source_task = source_resource = ""

    async def source(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        nonlocal archive, source_task, source_resource
        headers = await _calendar_backup_headers(client, harness)
        records = TaskTestRecords(client, headers)
        section = await records.create(
            "ResourceSection", name="Archive studio", kind="place"
        )
        source_resource = await records.create(
            "PlanningResource", name="Mixer", section=section, capacity=2
        )
        owner = await records.create("TaskList", name="Archive sessions")
        board = str(uuid4())
        configured = await client.put(
            f"{ROOT}/lists/{owner}/boards",
            headers=headers,
            json={
                "expectedRevision": 0,
                "listResourceIds": [source_resource],
                "boards": [
                    {
                        "id": board,
                        "key": "sessions",
                        "name": "Sessions",
                        "allowedTypeIds": ["task"],
                        "autoResourceIds": [source_resource],
                    }
                ],
            },
        )
        assert configured.is_success, configured.text
        source_task = await records.create(
            "Task", name="Archive rehearsal", lists=[owner]
        )
        # The list refers back to its task. Matching the list and the task's
        # board now requires solving the cycle together.
        await records.patch(
            "TaskList",
            owner,
            scheduleNotes={
                "type": "doc",
                "content": [
                    {
                        "type": "paragraph",
                        "content": [
                            {
                                "type": "text",
                                "text": "Session",
                                "marks": [
                                    {
                                        "type": "link",
                                        "attrs": {
                                            "href": f"/records/Task/{source_task}"
                                        },
                                    }
                                ],
                            }
                        ],
                    }
                ],
            },
        )
        row = await records.get("Task", source_task)
        booked = await client.post(
            f"/api/records/Task/{source_task}/distribute",
            headers=headers,
            json={
                "listId": owner,
                "boardId": board,
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "inputs": {
                    "startAt": START,
                    "scheduledEndAt": END,
                },
            },
        )
        assert booked.is_success, booked.text
        exported = await client.post(
            f"{base}/export", headers=headers, json={"selection": selection}
        )
        assert exported.is_success, exported.text
        archive = base64.b64encode(exported.content).decode()

    async def destination(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        headers = await _calendar_backup_headers(client, harness)
        request = {"archive": archive, "selection": selection}
        preview = await client.post(f"{base}/preview", headers=headers, json=request)
        assert preview.is_success, preview.text
        assert not preview.json()["issues"], preview.json()["issues"]
        restored = await client.post(f"{base}/restore", headers=headers, json=request)
        assert restored.is_success, restored.text
        exported = await client.post(
            f"{base}/export", headers=headers, json={"selection": selection}
        )
        assert exported.is_success, exported.text
        before = decode_archive(exported.content)
        repeated = await client.post(f"{base}/restore", headers=headers, json=request)
        assert repeated.is_success, repeated.text
        replay = await client.post(
            f"{base}/export", headers=headers, json={"selection": selection}
        )
        assert replay.is_success, replay.text
        assert decode_archive(replay.content) == before
        sections = before
        tasks = json.loads(sections["records:Task"])
        (task,) = (
            key
            for key, row in tasks.items()
            if row["values"]["name"] == "Archive rehearsal"
        )
        ((owner, list_row),) = json.loads(sections["records:TaskList"]).items()
        notes = list_row["values"]["scheduleNotes"]
        assert (
            notes["content"][0]["content"][0]["marks"][0]["attrs"]["href"]
            == f"/records/Task/{task}"
        )
        assert tasks[task]["relations"]["lists"][0]["target_id"] == owner
        (resource,) = json.loads(sections["records:PlanningResource"])
        assert task != source_task
        assert resource != source_resource
        resource_sections = json.loads(sections["records:ResourceSection"])
        assert len(resource_sections) == len(FACTORY_RESOURCE_SECTIONS) + 1
        assert {
            str(identity) for identity in FACTORY_RESOURCE_SECTIONS
        } <= resource_sections.keys()
        reservations = await client.get(
            f"{ROOT}/tasks/{task}/reservations", headers=headers
        )
        assert reservations.is_success, reservations.text
        (session,) = reservations.json()["reservations"]
        (allocation,) = session["allocations"]
        assert allocation["targetId"] == resource
        assert session["id"] in json.loads(sections["records:Booking"])
        (marker,) = (
            row
            for token, row in json.loads(sections["collaboration"]).items()
            if token.startswith("mp_board_booking_session/")
        )
        assert marker == {"task_id": task, "booking_id": session["id"]}
        await _check_archive_board_replacement(
            client, headers, archive, tasks[task]["values"]["boardId"]
        )
        # This command removes only the reservation owned by the board.
        await TaskTestRecords(client, headers).patch(
            "Task", task, startAt=None, scheduledEndAt=None, allDay=False
        )
        after = await client.get(f"{ROOT}/tasks/{task}/reservations", headers=headers)
        assert after.is_success, after.text
        assert after.json()["reservations"] == []

    run_http_scenario(source, timeout=90)
    run_http_scenario(destination, timeout=90)


async def _check_archive_board_replacement(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    archive: str,
    board: str,
) -> None:
    base = "/api/admin/backup"
    sections, hints = decode_archive_with_identities(base64.b64decode(archive))
    settings = json.loads(sections["settings"])
    (source,) = (
        row["definition"]
        for token, row in settings.items()
        if token.startswith("mp_task_board/")
    )
    source["name"] = "Updated schedule"

    def request() -> dict[str, object]:
        data = encode_archive(
            sections | {"settings": pack_json(settings)}, identity_hints=hints
        )
        return {"archive": base64.b64encode(data).decode(), "selection": ["settings"]}

    token = f'settings/mp_task_board/["{board}"]'
    changed = request()
    preview = await client.post(f"{base}/preview", headers=headers, json=changed)
    assert preview.is_success, preview.text
    (conflict,) = (row for row in preview.json()["conflicts"] if row["token"] == token)
    approved = {"replacements": {token: conflict["revision"]}}
    before = await client.post(f"{base}/restore", headers=headers, json=changed)
    assert before.is_success, before.text

    async def board_name() -> str:
        response = await client.post(
            f"{base}/export", headers=headers, json={"selection": ["settings"]}
        )
        assert response.is_success, response.text
        rows = json.loads(decode_archive(response.content)["settings"])
        return str(rows[f'mp_task_board/["{board}"]']["definition"]["name"])

    assert await board_name() == "Sessions"

    # Acceptance must validate workflow hooks even on an already matched board.
    hook = str(uuid4())
    source["stages"][0]["workflowIds"] = [hook]
    bad = await client.post(
        f"{base}/restore", headers=headers, json=request() | approved
    )
    assert bad.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, bad.text
    error = bad.json()["error"]
    assert error["code"] == "BACKUP_DEPENDENCY_INVALID"
    assert any(
        issue["field"] == "workflowIds" and issue["reference"] == hook
        for issue in error["details"]["issues"]
    )
    assert await board_name() == "Sessions"

    after = await client.post(
        f"{base}/restore", headers=headers, json=changed | approved
    )
    assert after.is_success, after.text
    assert await board_name() == "Updated schedule"
