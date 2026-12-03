"""Moving a dependency reschedules the conflicting studio session atomically."""

from __future__ import annotations

from dataclasses import dataclass
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.workers.host import WorkerHost
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_task_distribution_postgres import create_test_board
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_shortening_the_intermediate_predecessor_preserves_a_booked_successor() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        sessions = await Sessions.create(client, case.admin_headers)
        records = sessions.records
        first = await records.create(
            "Task",
            name="Brief",
            startAt="2027-01-04T08:00:00Z",
            scheduledEndAt="2027-01-04T09:00:00Z",
        )
        middle = await records.create(
            "Task",
            name="Arrange",
            predecessors=[first],
            startAt="2027-01-04T09:00:00Z",
            scheduledEndAt="2027-01-05T09:00:00Z",
        )
        last = await records.create("Task", name="Record", predecessors=[middle])
        booking = await sessions.reserve(5, 10, 11, last)
        old = await records.get("Booking", booking)
        body = {
            "expectedVersion": (await records.get("Task", first))["version"],
            "modelRevision": sessions.revisions["Task"],
            "values": {"scheduledEndAt": "2027-01-04T13:00:00Z"},
            "bookingChoices": {booking: {"action": "shortenPredecessor"}},
        }
        url = f"/api/records/Task/{first}/schedule/"
        preview = await client.post(
            url + "preview", json=body, headers=case.admin_headers
        )
        assert preview.is_success, preview.text
        assert not preview.json()["conflicts"]
        saved = await client.post(
            url + "apply",
            json={**body, "expectedVersions": preview.json()["expectedVersions"]},
            headers=case.admin_headers,
        )
        assert saved.is_success, saved.text
        assert (await records.get("Booking", booking)) == old
        values = cast("dict[str,object]", (await records.get("Task", middle))["values"])
        assert values["startAt"] == "2027-01-04T13:00:00Z"
        assert values["scheduledEndAt"] == "2027-01-05T10:00:00Z"

    run_http_scenario(scenario, timeout=90)


@dataclass
class Sessions:
    client: httpx.AsyncClient
    headers: dict[str, str]
    records: TaskTestRecords
    room: str
    room_version: int
    revisions: dict[str, str]

    @classmethod
    async def create(
        cls, client: httpx.AsyncClient, headers: dict[str, str]
    ) -> Sessions:
        records = TaskTestRecords(client, headers)
        section = await records.create("ResourceSection", name="Studio", kind="place")
        room = await records.create(
            "PlanningResource", name="Room A", section=section, capacity=1
        )
        catalog = (
            await client.get("/api/task-planning/resources", headers=headers)
        ).json()
        room_version = next(r["version"] for r in catalog["targets"] if r["id"] == room)
        return cls(
            client, headers, records, room, room_version, catalog["modelRevisions"]
        )

    async def reserve(self, day: int, start: int, end: int, linked: str | None) -> str:
        first = f"2027-01-{day:02d}T{start:02d}:00:00Z"
        last = f"2027-01-{day:02d}T{end:02d}:00:00Z"
        versions = {self.room: self.room_version}
        if linked:
            versions[linked] = cast(
                "int", (await self.records.get("Task", linked))["version"]
            )
        result = await self.client.post(
            "/api/task-planning/reservations",
            headers=self.headers,
            json={
                "title": "Booking",
                "standalone": linked is None,
                "taskId": linked,
                "startAt": first,
                "endAt": last,
                "allocations": [
                    {
                        "targetId": self.room,
                        "quantity": 1,
                        "startAt": first,
                        "endAt": last,
                    }
                ],
                "modelRevisions": self.revisions,
                "expectedVersions": versions,
            },
        )
        assert result.is_success, result.text
        return str(result.json()["id"])


def test_preview_retains_thursday_moves_tuesday_and_rejects_stale_reservation() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        sessions = await Sessions.create(client, headers)
        records = sessions.records
        previous = await records.create(
            "Task",
            name="Arrangement",
            startAt="2027-01-04T09:00:00Z",
            scheduledEndAt="2027-01-04T18:00:00Z",
        )
        next_task = await records.create(
            "Task", name="Recording", predecessors=[previous]
        )
        tuesday = await sessions.reserve(5, 9, 10, next_task)
        thursday = await sessions.reserve(7, 9, 10, next_task)
        await sessions.reserve(5, 10, 12, None)
        original = await records.get("Booking", thursday)
        root = await records.get("Task", previous)
        payload: dict[str, object] = {
            "modelRevision": sessions.revisions["Task"],
            "expectedVersion": root["version"],
            "values": {"scheduledEndAt": "2027-01-05T10:00:00Z"},
        }
        base = f"/api/records/Task/{previous}/schedule/"
        unsafe = await client.patch(
            f"/api/records/Task/{previous}", headers=headers, json=payload
        )
        assert unsafe.status_code == HTTPStatus.CONFLICT, unsafe.text
        preview = await client.post(base + "preview", headers=headers, json=payload)
        assert preview.is_success, preview.text
        conflict = preview.json()["conflicts"][0]
        assert conflict["id"] == tuesday
        assert {v["key"] for v in conflict["choices"]} == {
            "shortenPredecessor",
            "moveBooking",
        }
        assert (await records.get("Task", previous)) == root
        assert (await records.get("Booking", thursday)) == original
        choice = next(v for v in conflict["choices"] if v["key"] == "moveBooking")
        assert choice["after"]["startAt"].startswith("2027-01-05T12:00")
        shorten = await client.post(
            base + "preview",
            headers=headers,
            json={
                **payload,
                "bookingChoices": {tuesday: {"action": "shortenPredecessor"}},
            },
        )
        assert shorten.is_success, shorten.text
        assert not shorten.json()["bookingChanges"]
        payload["bookingChoices"] = {
            tuesday: {"action": "moveBooking", "startAt": choice["after"]["startAt"]}
        }
        selected = await client.post(base + "preview", headers=headers, json=payload)
        assert selected.is_success, selected.text
        assert selected.json()["conflicts"] == []
        assert [s["id"] for s in selected.json()["bookingChanges"]] == [tuesday]
        versions = selected.json()["expectedVersions"]
        stale = await client.post(
            base + "apply",
            headers=headers,
            json={
                **payload,
                "expectedVersions": {**versions, tuesday: versions[tuesday] + 1},
            },
        )
        assert stale.status_code == HTTPStatus.CONFLICT, stale.text
        assert (await records.get("Task", previous)) == root
        saved = await client.post(
            base + "apply",
            headers=headers,
            json={**payload, "expectedVersions": versions},
        )
        assert saved.is_success, saved.text
        assert (await records.get("Booking", thursday)) == original
        dates = cast(
            "dict[str,object]", (await records.get("Task", next_task))["values"]
        )
        assert dates["startAt"] == "2027-01-05T12:00:00Z"
        assert dates["scheduledEndAt"] == "2027-01-07T10:00:00Z"

    run_http_scenario(scenario, timeout=90)


def test_moving_session_beyond_parent_deadline_requires_confirmation() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        sessions = await Sessions.create(client, case.admin_headers)
        records = sessions.records
        parent = await records.create(
            "Task", name="Release", dueAt="2027-01-07T18:00:00Z"
        )
        previous = await records.create(
            "Task",
            name="Arrange",
            startAt="2027-01-04T09:00:00Z",
            scheduledEndAt="2027-01-04T18:00:00Z",
        )
        task = await records.create(
            "Task",
            name="Record",
            parent=parent,
            predecessors=[previous],
            dueAt="2027-01-07T18:00:00Z",
        )
        booking = await sessions.reserve(5, 9, 10, task)
        before = await records.get("Task", parent)
        root = await records.get("Task", previous)
        base = f"/api/records/Task/{previous}/schedule/"
        payload = {
            "modelRevision": sessions.revisions["Task"],
            "expectedVersion": root["version"],
            "values": {"scheduledEndAt": "2027-01-05T10:00:00Z"},
            "bookingChoices": {
                booking: {"action": "moveBooking", "startAt": "2027-01-08T12:00:00Z"}
            },
        }
        proposed = await client.post(
            base + "preview", headers=case.admin_headers, json=payload
        )
        assert proposed.is_success, proposed.text
        assert [(c["id"], c["reason"]) for c in proposed.json()["conflicts"]] == [
            (parent, "parentDeadline")
        ]
        assert (await records.get("Task", parent)) == before
        confirmed = {
            **payload,
            "confirmParentDeadlines": [parent],
            "expectedVersions": proposed.json()["expectedVersions"],
        }
        saved = await client.post(
            base + "apply", headers=case.admin_headers, json=confirmed
        )
        assert saved.is_success, saved.text
        assert await records.due(parent) == "2027-01-08T13:00:00Z"
        assert await records.due(task) == "2027-01-08T13:00:00Z"

    run_http_scenario(scenario, timeout=90)


@pytest.mark.parametrize("human", [False, True])
def test_automatic_booking_conflict_preserves_or_waits_for_a_human(
    *, human: bool
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        sessions = await Sessions.create(client, case.admin_headers)
        records = sessions.records
        previous = await records.create(
            "Task",
            name="Arrange",
            startAt="2027-01-04T09:00:00Z",
            scheduledEndAt="2027-01-04T18:00:00Z",
        )
        task = await records.create("Task", name="Record", predecessors=[previous])
        reservation = await sessions.reserve(5, 9, 10, task)
        submitted = {"scheduledEndAt": "2027-01-05T12:00:00Z"}
        if human:
            submitted["startAt"] = "2027-01-05T10:00:00Z"
        definition: dict[str, object] = {
            "name": "Reschedule",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "kind": "trigger", "label": "Start"},
                    {
                        "id": "move",
                        "kind": "update",
                        "label": "Move",
                        "config": {
                            "objectKey": "Task",
                            "recordId": previous,
                            "values": submitted,
                        },
                    },
                    {"id": "end", "kind": "end", "label": "End"},
                ],
                "edges": [
                    {"source": "start", "target": "move"},
                    {"source": "move", "target": "end"},
                ],
            },
        }
        workflow = uuid4()
        admin = await harness.container.get(WorkflowAdministration)
        await admin.save(case.admin_id, workflow, 0, "Reschedule", definition)
        await admin.publish(case.admin_id, workflow, 1)
        runs = await harness.container.get(WorkflowExecutions)
        run = await runs.invoke(case.admin_id, workflow, "booking", {})
        worker = await harness.container.get(WorkerHost)
        await finish(worker)
        state = await runs.get(case.admin_id, run.id)
        if human:
            assert state["status"] == "waiting", state
            waits = await harness.container.get(WorkflowHumanTasks)
            pending = await waits.pending(case.admin_id)
            wait = next(t for t in pending if t.run_id == run.id)
            field = wait.spec.fields[0]
            # A different dispatcher takes the proposed time before the reply.
            await sessions.reserve(5, 12, 13, None)
            await waits.resolve(
                case.admin_id,
                wait.id,
                {field.key: field.options[0]},
                revision=wait.run_revision,
            )
            await finish(worker)
            assert (await runs.get(case.admin_id, run.id))["status"] == "waiting"
            retry = next(
                t for t in await waits.pending(case.admin_id) if t.run_id == run.id
            )
            assert retry.id == wait.id
            assert retry.run_revision > wait.run_revision
            field = retry.spec.fields[0]
            await waits.resolve(
                case.admin_id,
                retry.id,
                {field.key: field.options[0]},
                revision=retry.run_revision,
            )
            await finish(worker)
            state = await runs.get(case.admin_id, run.id)
            assert not [
                t for t in await waits.pending(case.admin_id) if t.run_id == run.id
            ]
        assert state["status"] == "succeeded", state
        booking = cast(
            "dict[str,object]", (await records.get("Booking", reservation))["values"]
        )
        source = cast(
            "dict[str,object]", (await records.get("Task", previous))["values"]
        )
        if human:
            assert booking["startAt"] == "2027-01-05T13:00:00Z"
        else:
            assert booking["startAt"] == "2027-01-05T09:00:00Z"
            assert source["scheduledEndAt"] == booking["startAt"]
            center = (
                await client.get("/api/notifications", headers=case.admin_headers)
            ).json()
            assert any(n["kind"] == "resource_conflict" for n in center["items"])

    run_http_scenario(scenario, timeout=90)


def test_reservations_own_planned_bounds_but_leave_deadlines_editable() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        sessions = await Sessions.create(client, case.admin_headers)
        records = sessions.records
        listing = await records.create("TaskList", name="Sessions", bookingEnabled=True)
        meeting = await records.create("Task", name="Meeting", lists=[listing])
        board, _ = await create_test_board(client, case.admin_headers, listing)
        row = await records.get("Task", meeting)
        placed = await client.post(
            f"/api/records/Task/{meeting}/distribute",
            headers=case.admin_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "listId": listing,
                "boardId": board,
                "typeId": "meeting",
                "assigneeId": str(case.member_id),
            },
        )
        assert placed.is_success, placed.text
        for with_slot in (False, True):
            if with_slot:
                await sessions.reserve(5, 10, 11, meeting)
            before = await records.get("Task", meeting)
            url = f"/api/records/Task/{meeting}"
            body = {
                "expectedVersion": before["version"],
                "modelRevision": before["modelRevision"],
                "values": {"startAt": "2027-01-05T09:00:00Z"},
            }
            for res in (
                await client.post(
                    url + "/schedule/preview", headers=case.admin_headers, json=body
                ),
                await client.patch(url, headers=case.admin_headers, json=body),
            ):
                assert not res.is_success, res.text
                assert res.json()["error"]["code"] == "TASK_RESOURCE_CALENDAR_REQUIRED"
            assert await records.get("Task", meeting) == before
            await records.patch(
                "Task", meeting, dueAt=f"2027-01-{7 + int(with_slot):02}T10:00:00Z"
            )

    run_http_scenario(scenario, timeout=90)
