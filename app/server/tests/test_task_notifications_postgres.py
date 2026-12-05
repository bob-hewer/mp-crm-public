"""Durable reminders and daily Task digest respect recipient and row access."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, time, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy import func, select

from mp_crm.core.access.models import Permission
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.task_notification_schedule import (
    TaskDigestDelivery,
    TaskNotificationScheduler,
    reminder_time,
)
from mp_crm.records.task_reminders import DeadlineReminder
from mp_crm.workers.host import WorkerHost
from tests.execution_support import next_job
from tests.replay_support import replay_key
from tests.test_access_postgres import (
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


async def inbox(
    client: httpx.AsyncClient, headers: dict[str, str]
) -> list[dict[str, object]]:
    response = await client.get("/api/notifications", headers=headers)
    assert response.status_code == HTTPStatus.OK, response.text
    return cast("list[dict[str, object]]", response.json()["items"])


def test_reminder_delivers_once_and_cannot_be_read_or_cleared_by_another_user() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        tasks = TaskTestRecords(client, case.admin_headers)
        task = await tasks.create("Task", name="Call the studio")
        path = f"/api/records/Task/{task}/reminders"
        settings = await client.get(path, headers=tasks.headers)
        assert settings.status_code == HTTPStatus.OK, settings.text
        assert settings.json() == {"revision": None, "rules": [], "hasDeadline": False}
        delivery = datetime.now(UTC) + timedelta(seconds=4)
        response = await client.put(
            path,
            headers=tasks.headers,
            json={
                "revision": None,
                "rules": [{"kind": "at_time", "runAt": delivery.isoformat()}],
            },
        )
        assert response.status_code == HTTPStatus.OK, response.text
        worker = await harness.container.get(WorkerHost)
        # The worker compares its PostgreSQL clock with the requested instant.
        for _ in range(48):
            result = await worker.once()
            if result.status != "idle":
                break
            await asyncio.sleep(0.25)
        else:
            pytest.fail("The reminder was not claimed after its delivery time")
        assert result.status == "succeeded"
        [notice] = await inbox(client, tasks.headers)
        assert notice["kind"] == "task_reminder"
        assert notice["payload"] == {"taskId": task, "title": "Call the studio"}
        assert notice["read"] is False
        assert await inbox(client, case.member_headers) == []
        acknowledge = "/api/notifications/acknowledge"
        ids = [notice["id"]]
        foreign = await client.post(
            acknowledge, headers=case.member_headers, json={"ids": ids, "dismiss": True}
        )
        assert foreign.status_code == HTTPStatus.NO_CONTENT, foreign.text
        read = await client.post(acknowledge, headers=tasks.headers, json={"ids": ids})
        assert read.status_code == HTTPStatus.NO_CONTENT, read.text
        assert (await inbox(client, tasks.headers))[0]["read"] is True
        dismiss = await client.post(
            acknowledge, headers=tasks.headers, json={"ids": ids, "dismiss": True}
        )
        assert dismiss.status_code == HTTPStatus.NO_CONTENT, dismiss.text
        assert await inbox(client, tasks.headers) == []
        assert (await worker.once()).status == "idle"

    run_http_scenario(scenario)


def test_digest_uses_personal_day_start_and_excludes_private_tasks() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        await permission_rules(harness, case, Permission("Task", "read", "all"))
        await assign_test_role(harness, case)
        tasks = TaskTestRecords(client, case.admin_headers)
        zone = ZoneInfo("Europe/Moscow")
        async with harness.database.engine.connect() as connection:
            database_now = await connection.scalar(select(func.clock_timestamp()))
        assert isinstance(database_now, datetime)

        # Freeze the business clock well inside the delivery window.
        # PostgreSQL still decides when durable jobs become eligible.
        local = (
            (database_now - timedelta(hours=6))
            .astimezone(zone)
            .replace(second=30, microsecond=0)
        )
        fixed_now = local.astimezone(UTC)
        today = datetime.combine(local.date(), time(12), zone)
        yesterday = today - timedelta(days=1)
        private = await tasks.create(
            "TaskList", name="Private digest list", isPrivate=True
        )
        await tasks.create("Task", name="Visible today", startAt=today.isoformat())
        await tasks.create("Task", name="Deadline only", dueAt=today.isoformat())
        await tasks.create("Task", name="Visible overdue", dueAt=yesterday.isoformat())
        await tasks.create(
            "Task", name="Already complete", startAt=today.isoformat(), completed=True
        )
        await tasks.create(
            "Task", name="Private today", startAt=today.isoformat(), lists=[private]
        )
        path = "/api/ui/preferences"
        current = await client.get(path, headers=case.member_headers)
        assert current.status_code == HTTPStatus.OK, current.text
        body = current.json()
        assert body["values"]["taskDayStart"] == "09:00"
        previous_hour = (local.hour + 1) % 24
        values = body["values"] | {
            "timeZone": zone.key,
            "taskDayStart": local.strftime("%H:%M"),
            "taskCalendar": {"startHour": previous_hour, "dailyDigest": True},
        }
        with (
            patch(
                "mp_crm.core.execution.task_notification_schedule.datetime",
                wraps=datetime,
            ) as schedule_clock,
            patch(
                "mp_crm.workers.task_notification.datetime",
                wraps=datetime,
            ) as delivery_clock,
        ):
            schedule_clock.now.return_value = fixed_now
            delivery_clock.now.return_value = fixed_now
            updated = await client.put(
                path,
                headers=case.member_headers,
                json={
                    "expectedVersion": body["version"],
                    "values": values,
                },
            )
            assert updated.status_code == HTTPStatus.OK, updated.text

            # A queued calendar-hour job from the previous version finds the new slot.
            queue = await harness.container.get(TaskNotificationScheduler)
            uow = await harness.container.get(IUnitOfWork)
            job = TaskDigestDelivery(
                day=yesterday.date(), zone=zone.key, hour=previous_hour
            )
            await uow.execute(lambda: queue.enqueue_digest(case.member_id, job))
            worker = await harness.container.get(WorkerHost)
            assert (await next_job(worker.once)).status == "succeeded"
            assert await inbox(client, case.member_headers) == []
            assert (await next_job(worker.once)).status == "succeeded"
            assert await inbox(client, case.admin_headers) == []
            [summary] = await inbox(client, case.member_headers)
            assert summary["kind"] == "task_digest"
            assert summary["payload"] == {
                "day": local.date().isoformat(),
                "today": 1,
                "overdue": 1,
            }
            assert (await worker.once()).status == "idle"

    run_http_scenario(scenario)


def test_interval_reminder_uses_requested_anchor_and_follows_new_dates() -> None:
    start = datetime.now(UTC)
    end = start + timedelta(hours=2)
    rule = DeadlineReminder(kind="before_end", minutes=15)
    assert reminder_time(rule, None, start, end) == end - timedelta(minutes=15)
    assert reminder_time(rule, None, start, None) is None


def test_create_task_and_personal_reminders_commit_and_replay_together() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = {
            **case.admin_headers,
            "Idempotency-Key": replay_key("quick-reminders"),
        }
        revision = await client.get("/api/metadata/objects/Task", headers=headers)
        route = "/api/records/Task"
        rules = [{"kind": "before_start", "minutes": 15}]
        values = {"name": "Quick reminder"}
        payload = {
            "modelRevision": revision.json()["modelRevision"],
            "values": values,
            "taskReminders": rules,
        }
        invalid = await client.post(route, headers=headers, json=payload)
        assert invalid.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, invalid.text
        values["startAt"] = (datetime.now(UTC) + timedelta(days=1)).isoformat()
        created = await client.post(route, headers=headers, json=payload)
        assert created.status_code == HTTPStatus.CREATED, created.text
        repeated = await client.post(route, headers=headers, json=payload)
        assert repeated.status_code == HTTPStatus.CREATED, repeated.text
        assert repeated.json()["id"] == created.json()["id"]
        settings = await client.get(
            f"{route}/{created.json()['id']}/reminders", headers=headers
        )
        assert settings.json()["rules"] == rules
        rules[0]["minutes"] = 60
        different = await client.post(route, headers=headers, json=payload)
        assert different.status_code == HTTPStatus.CONFLICT, different.text
        page = await client.post(
            f"{route}/query",
            headers=headers,
            json={
                "filters": [{"field": "name", "op": "eq", "value": "Quick reminder"}]
            },
        )
        assert page.status_code == HTTPStatus.OK, page.text
        assert page.json()["total"] == 1

    run_http_scenario(scenario)
