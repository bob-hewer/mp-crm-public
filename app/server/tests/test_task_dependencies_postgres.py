"""Finish-to-start paths and dependency transitions share ordinary Task commands."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords
from tests.test_task_schedule_postgres import stamp

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_finish_to_start_preserves_gaps_and_checks_the_join_and_cycle() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        first = await records.create(
            "Task", name="Arrangement", startAt=stamp(1), scheduledEndAt=stamp(4)
        )
        mix = await records.create(
            "Task",
            name="Mix",
            predecessors=[first],
            startAt=stamp(5),
            scheduledEndAt=stamp(7),
        )
        master = await records.create(
            "Task",
            name="Master",
            predecessors=[first],
            startAt=stamp(9),
            scheduledEndAt=stamp(10),
        )
        final = await records.create(
            "Task",
            name="Publish",
            predecessors=[mix, master],
            startAt=stamp(11),
            scheduledEndAt=stamp(13),
        )
        await records.patch("Task", first, scheduledEndAt=stamp(9))
        for task, expected_start, expected_end in (
            (mix, 9, 11),
            (master, 9, 10),
            (final, 11, 13),
        ):
            values = cast(
                "dict[str, object]", (await records.get("Task", task))["values"]
            )
            assert (values["startAt"], values["scheduledEndAt"]) == (
                stamp(expected_start),
                stamp(expected_end),
            )
        await records.patch("Task", first, scheduledEndAt=stamp(12))
        values = cast("dict[str, object]", (await records.get("Task", final))["values"])
        assert (values["startAt"], values["scheduledEndAt"]) == (stamp(14), stamp(16))
        row = await records.get("Task", first)
        cycle = await client.patch(
            f"/api/records/Task/{first}",
            headers=case.admin_headers,
            json={
                "modelRevision": row["modelRevision"],
                "expectedVersion": row["version"],
                "values": {"predecessors": [final]},
            },
        )
        assert cycle.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, cycle.text

    run_http_scenario(scenario)


def test_default_block_and_override_apply_to_generic_completion() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        previous = await records.create("Task", name="Demo")
        next_id = await records.create("Task", name="Record", predecessors=[previous])
        row = await records.get("Task", next_id)
        patch = {
            "modelRevision": row["modelRevision"],
            "expectedVersion": row["version"],
        }
        blocked = await client.patch(
            f"/api/records/Task/{next_id}",
            headers=case.admin_headers,
            json={
                **patch,
                "values": {"completed": True},
            },
        )
        assert blocked.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, blocked.text
        rules = f"/api/records/Task/{next_id}/predecessors/{previous}/rules"
        state = await client.get(rules, headers=case.admin_headers)
        assert state.status_code == HTTPStatus.OK, state.text
        assert state.json()["blockCompletion"] is True
        changed = await client.put(
            rules,
            headers=case.admin_headers,
            json={
                **patch,
                "expectedPredecessorVersion": (await records.get("Task", previous))[
                    "version"
                ],
                "blockCompletion": False,
                "stageRules": [],
            },
        )
        assert changed.status_code == HTTPStatus.OK, changed.text
        await records.patch("Task", next_id, completed=True)

    run_http_scenario(scenario)


def test_deadline_shortens_or_requires_a_milestone_and_never_partially_applies() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        source = await records.create(
            "Task", name="Demo ready", startAt=stamp(1), scheduledEndAt=stamp(4)
        )
        one = await records.create(
            "Task",
            name="Session",
            predecessors=[source],
            startAt=stamp(4),
            scheduledEndAt=stamp(8),
            dueAt=stamp(8),
        )
        two = await records.create(
            "Task",
            name="Delivery",
            predecessors=[source],
            startAt=stamp(5),
            scheduledEndAt=stamp(7),
            dueAt=stamp(8),
        )
        await records.patch("Task", source, scheduledEndAt=stamp(6))
        data = cast("dict[str, object]", (await records.get("Task", one))["values"])
        assert (data["startAt"], data["scheduledEndAt"]) == (stamp(6), stamp(8))
        row = await records.get("Task", source)
        path = f"/api/records/Task/{source}/schedule"
        payload: dict[str, object] = {
            "modelRevision": row["modelRevision"],
            "expectedVersion": row["version"],
            "values": {"scheduledEndAt": stamp(8)},
        }
        preview = await client.post(
            f"{path}/preview", json=payload, headers=case.admin_headers
        )
        assert preview.is_success, preview.text
        assert {
            (item["id"], item["reason"]) for item in preview.json()["conflicts"]
        } == {(one, "milestoneRequired"), (two, "milestoneRequired")}
        payload["expectedVersions"] = preview.json()["expectedVersions"]
        partial = await client.post(
            f"{path}/apply",
            json={**payload, "confirmMilestones": [one]},
            headers=case.admin_headers,
        )
        assert partial.status_code == HTTPStatus.CONFLICT, partial.text
        assert (await records.get("Task", source))["version"] == row["version"]
        impossible = await client.post(
            f"{path}/preview",
            json={**payload, "values": {"scheduledEndAt": stamp(9)}},
            headers=case.admin_headers,
        )
        assert impossible.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
            impossible.text
        )
        assert stamp(8) in impossible.text
        failed = await client.patch(
            f"/api/records/Task/{source}",
            headers=case.admin_headers,
            json={
                "expectedVersion": row["version"],
                "modelRevision": row["modelRevision"],
                "values": {"scheduledEndAt": stamp(9)},
            },
        )
        assert failed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, failed.text
        for key, version in preview.json()["expectedVersions"].items():
            assert (await records.get("Task", key))["version"] == version
        payload["confirmMilestones"] = [one, two]
        applied = await client.post(
            f"{path}/apply", json=payload, headers=case.admin_headers
        )
        assert applied.is_success, applied.text
        for key in (one, two):
            values = cast(
                "dict[str, object]", (await records.get("Task", key))["values"]
            )
            assert (
                values["startAt"],
                values["scheduledEndAt"],
                values["typeId"],
                values["duration"],
            ) == (stamp(8), stamp(8), "milestone", 0)
        # A milestone can be a predecessor and move as a single instant.
        chain = await records.create(
            "Task",
            name="After milestone",
            startAt=stamp(8),
            scheduledEndAt=stamp(9),
            predecessors=[one],
        )
        await records.patch("Task", one, dueAt=None, startAt=stamp(9))
        values = cast("dict[str, object]", (await records.get("Task", chain))["values"])
        assert (values["startAt"], values["scheduledEndAt"]) == (stamp(9), stamp(10))

    run_http_scenario(scenario)


def test_stage_pair_blocks_board_drop_and_completion_until_predecessor_advances() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        records = TaskTestRecords(client, case.admin_headers)
        list_id = await records.create("TaskList", name="Studio")
        board_id = str(uuid4())
        configured = await client.put(
            f"/api/task-planning/lists/{list_id}/boards",
            headers=case.admin_headers,
            json={
                "expectedRevision": 0,
                "boards": [
                    {
                        "id": board_id,
                        "key": "record",
                        "name": "Record",
                        "allowedTypeIds": ["task"],
                    }
                ],
            },
        )
        assert configured.is_success, configured.text
        board = configured.json()["boards"][0]
        stages = {s["role"]: s["id"] for s in board["stages"]}
        predecessor = await records.create("Task", name="Demo", lists=[list_id])
        successor = await records.create(
            "Task", name="Recording", lists=[list_id], predecessors=[predecessor]
        )

        async def drop(key: str, stage: str) -> httpx.Response:
            row = await records.get("Task", key)
            return await client.post(
                f"/api/records/Task/{key}/distribute",
                headers=case.admin_headers,
                json={
                    "modelRevision": row["modelRevision"],
                    "expectedVersion": row["version"],
                    "listId": list_id,
                    "boardId": board_id,
                    "stageId": stage,
                },
            )

        for key in (predecessor, successor):
            placed = await drop(key, stages["start"])
            assert placed.is_success, placed.text
        url = f"/api/records/Task/{successor}/predecessors/{predecessor}/rules"
        state = await client.get(url, headers=case.admin_headers)
        assert state.is_success, state.text
        info = state.json()
        assert info["predecessorBoards"][0]["id"] == board_id
        assert info["successorBoards"][0]["id"] == board_id
        payload = {
            k: info[k]
            for k in ("modelRevision", "expectedVersion", "expectedPredecessorVersion")
        }
        edited = await client.put(
            url,
            headers=case.admin_headers,
            json={
                **payload,
                "blockCompletion": False,
                "stageRules": [
                    {
                        "predecessorStageId": stages["start"],
                        "successorBoardId": board_id,
                        "allowedStageIds": [stages["normal"]],
                    }
                ],
            },
        )
        assert edited.is_success, edited.text
        stale = await client.put(
            url,
            headers=case.admin_headers,
            json={**payload, "blockCompletion": True, "stageRules": []},
        )
        assert stale.status_code == HTTPStatus.CONFLICT, stale.text
        reduced = dict(board)
        reduced["stages"] = [s for s in board["stages"] if s["role"] != "normal"]
        reduced["transitions"] = [
            t
            for t in board["transitions"]
            if stages["normal"] not in (t["fromStageId"], t["toStageId"])
        ]
        blocked_remove = await client.put(
            f"/api/task-planning/lists/{list_id}/boards",
            headers=case.admin_headers,
            json={
                "expectedRevision": configured.json()["revision"],
                "boards": [reduced],
            },
        )
        assert blocked_remove.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
            blocked_remove.text
        )
        assert "dependency rules" in blocked_remove.text
        progress = await drop(successor, stages["normal"])
        assert progress.is_success, progress.text
        for mode in ("board", "checkbox"):
            row = await records.get("Task", successor)
            if mode == "board":
                failed = await drop(successor, stages["success"])
            else:
                failed = await client.patch(
                    f"/api/records/Task/{successor}",
                    headers=case.admin_headers,
                    json={
                        "modelRevision": row["modelRevision"],
                        "expectedVersion": row["version"],
                        "values": {"completed": True},
                    },
                )
            assert failed.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, failed.text
            assert (await records.get("Task", successor))["version"] == row["version"]
        passed = await drop(predecessor, stages["normal"])
        assert passed.is_success, passed.text
        await records.patch("Task", successor, completed=True)

    run_http_scenario(scenario)
