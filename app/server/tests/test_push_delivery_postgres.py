"""Subscription ownership, transactional fanout and Web Push delivery."""

from __future__ import annotations

import asyncio
from base64 import urlsafe_b64decode
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import httpx
import pytest
from sqlalchemy import func, select, update

from mp_crm.core.execution.user_notifications import IUserNotificationRepository
from mp_crm.orm.push_tables import deliveries
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.notification_preferences import CATEGORIES
from mp_crm.records.storage import user_notifications
from mp_crm.workers.push import PushWorker
from tests.execution_support import next_job
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_task_deadline_postgres import TaskTestRecords

if TYPE_CHECKING:
    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

ENDPOINT = "https://fcm.googleapis.com/fcm/send/test"
BASE = "/api/notifications/push"
SUB = BASE + "/subscription"
STATUS = SUB + "/status"


UNCOMPRESSED_P256_SIZE = 65


async def registered_device(client: httpx.AsyncClient, case: Case) -> str:
    headers = case.admin_headers
    conf = await client.get(BASE + "/config", headers=headers)
    assert conf.status_code == HTTPStatus.OK, conf.text
    key: str = conf.json()["publicKey"]
    assert len(urlsafe_b64decode(key + "=")) == UNCOMPRESSED_P256_SIZE
    subscription = {"endpoint": ENDPOINT, "keys": {"auth": "A" * 22, "p256dh": key}}
    registered = await client.put(SUB, headers=headers, json=subscription)
    assert registered.status_code == HTTPStatus.NO_CONTENT, registered.text
    assert (
        await client.put(SUB, headers=headers, json=subscription)
    ).status_code == HTTPStatus.NO_CONTENT
    endpoint = {"endpoint": ENDPOINT}
    foreign = await client.request(
        "DELETE", SUB, headers=case.member_headers, json=endpoint
    )
    assert foreign.status_code == HTTPStatus.NO_CONTENT
    assert (
        await client.post(STATUS, headers=case.member_headers, json=endpoint)
    ).json() == {"enabled": False}
    assert (await client.post(STATUS, headers=headers, json=endpoint)).json() == {
        "enabled": True
    }

    return key


@pytest.mark.integration
def test_browser_delivery(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[httpx.Request] = []
    responses = iter(
        [HTTPStatus.SERVICE_UNAVAILABLE, HTTPStatus.CREATED, HTTPStatus.GONE]
    )

    async def send(
        _transport: httpx.AsyncHTTPTransport, request: httpx.Request
    ) -> httpx.Response:
        calls.append(request)
        await asyncio.sleep(0.02)
        return httpx.Response(next(responses), content=b"")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", send)

    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        headers = case.admin_headers
        key = await registered_device(client, case)
        endpoint = {"endpoint": ENDPOINT}
        task = await TaskTestRecords(client, headers).create("Task", name="Notify")
        repo = await harness.container.get(IUserNotificationRepository)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        worker = await harness.container.get(PushWorker)

        async def deliver() -> None:
            await repo.deliver(
                case.admin_id, "task_reminder", str(uuid4()), {"taskId": task}
            )
            # Make the fixture due according to PostgreSQL even when the host and
            # container clocks differ slightly.
            await uow.session.execute(
                update(user_notifications).values(created_at=func.now())
            )
            await uow.session.execute(
                update(deliveries).values(available_at=func.now())
            )

        async def rollback() -> None:
            await deliver()
            raise RuntimeError

        with pytest.raises(RuntimeError):
            await uow.execute(rollback)
        assert (await worker.once()).status == "idle"
        await uow.execute(deliver)
        assert (await next_job(worker.once)).status == "skipped"
        assert not calls
        prefs = "/api/ui/preferences"
        before = (await client.get(prefs, headers=headers)).json()
        chosen = {
            "badge": True,
            "categories": {
                name: {"popup": True, "push": name == "reminders"}
                for name in CATEGORIES
            },
        }
        saved = await client.put(
            prefs,
            headers=headers,
            json={
                "expectedVersion": before["version"],
                "values": {**before["values"], "notifications": chosen},
            },
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        await uow.execute(deliver)
        results = await asyncio.gather(worker.once(), worker.once())
        assert sorted(item.status for item in results) == ["idle", "retry"]
        assert (await worker.once()).status == "idle"
        async with harness.database.engine.begin() as connection:
            await connection.execute(update(deliveries).values(available_at=func.now()))
        assert (await next_job(worker.once)).status == "succeeded"
        assert calls[0].url == ENDPOINT
        assert calls[0].content == b""
        assert calls[0].headers["authorization"].startswith("vapid t=")
        assert calls[0].headers["authorization"].endswith("k=" + key)
        await uow.execute(deliver)
        assert (await next_job(worker.once)).status == "failed"
        assert (await client.post(STATUS, headers=headers, json=endpoint)).json() == {
            "enabled": False
        }
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(func.count()).select_from(deliveries))
                == 0
            )

    run_http_scenario(scenario, timeout=95)
