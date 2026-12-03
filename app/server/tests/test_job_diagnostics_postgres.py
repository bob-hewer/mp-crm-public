"""Operator queue facts use DB time, exact installed signatures and no payloads."""

from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import HandlerKey
from mp_crm.core.integrations.models import WEBHOOK_HANDLER
from mp_crm.core.workflows.http_models import HTTP_WORKFLOW_HANDLER
from mp_crm.orm.execution.diagnostics import MAX_INCOMPATIBLE_SIGNATURES
from mp_crm.orm.execution.tables import jobs
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from tests.execution_support import request, setup
from tests.test_auth_postgres import create_test_user, login_client, run_http_scenario
from tests.test_identity_postgres import password_value, run_identity_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PRIVATE = "private-record-value-must-not-appear"
EXPECTED_RUNNING = 2


def test_queue_diagnostics_counts_expired_and_unknown_without_mutation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, record = await setup(harness)
        repository = await harness.container.get(IJobRepository)
        uow = await harness.container.get(IUnitOfWork)
        registry = await harness.container.get(HandlerRegistry)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        async with harness.database.engine.connect() as connection:
            now = await connection.scalar(select(func.clock_timestamp()))
        assert isinstance(now, datetime)
        old = now - timedelta(minutes=5)
        future = now + timedelta(days=1)
        base = request(actor, record, key=PRIVATE)
        base = replace(base, payload={**base.payload, "values": {"name": PRIVATE}})

        async def enqueue(
            key: str, *, due: datetime = old, handler: HandlerKey = base.handler
        ) -> None:
            await repository.enqueue(
                replace(base, idempotency_key=key, run_at=due, handler=handler)
            )

        async def seed() -> None:
            await enqueue("expired")
            await enqueue("live")
            first = await repository.claim(
                (base.handler,), uuid4(), timedelta(seconds=45)
            )
            second = await repository.claim(
                (base.handler,), uuid4(), timedelta(seconds=45)
            )
            assert first is not None
            assert second is not None
            await raw.session.execute(
                update(jobs).where(jobs.c.id == first.job.id).values(leased_until=old)
            )
            for key in ("queued", "failed", "finished"):
                await enqueue(key)
            await enqueue("future", due=future)
            for signature in (
                *[
                    HandlerKey("future.handler", n + 1)
                    for n in range(MAX_INCOMPATIBLE_SIGNATURES)
                ],
                HandlerKey(base.handler.name, 999),
                HTTP_WORKFLOW_HANDLER,
                WEBHOOK_HANDLER,
            ):
                await enqueue(
                    f"signature:{signature.name}:{signature.version}",
                    due=future,
                    handler=signature,
                )
            await raw.session.execute(
                update(jobs)
                .where(jobs.c.dedupe_key.like("%:failed"))
                .values(status="failed", finished_at=now)
            )
            await raw.session.execute(
                update(jobs)
                .where(jobs.c.dedupe_key.like("%:finished"))
                .values(status="succeeded", finished_at=now)
            )

        await uow.execute(seed)
        async with harness.database.engine.connect() as connection:
            before = (
                (await connection.execute(select(jobs).order_by(jobs.c.id)))
                .mappings()
                .all()
            )
        report = await uow.execute(
            lambda: repository.diagnostics(registry.supported_keys()), read=True
        )
        assert report.queued == MAX_INCOMPATIBLE_SIGNATURES + 5
        assert report.running == EXPECTED_RUNNING
        assert report.failed == report.expired_claims == 1
        assert report.oldest_due_at == old
        assert report.incompatible_jobs == MAX_INCOMPATIBLE_SIGNATURES + 1
        assert len(report.incompatible) == MAX_INCOMPATIBLE_SIGNATURES
        assert report.incompatible_truncated
        assert PRIVATE not in str(report.public())
        assert "payload" not in str(report.public()).lower()
        assert report.public()["oldestDueAgeSeconds"] is not None
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(select(jobs).order_by(jobs.c.id))
            ).mappings().all() == before

    run_identity_scenario(scenario, timeout=60)


def test_diagnostics_http_requires_current_administrative_permission() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        path = "/api/operations/jobs/diagnostics"
        assert (await client.get(path)).status_code == HTTPStatus.UNAUTHORIZED
        csrf, _ = await login_client(client)
        result = await client.get(path)
        assert result.status_code == HTTPStatus.OK, result.text
        assert result.json() == {
            "observedAt": result.json()["observedAt"],
            "queued": 0,
            "running": 0,
            "failed": 0,
            "expiredClaims": 0,
            "oldestDueAt": None,
            "oldestDueAgeSeconds": None,
            "incompatibleJobs": 0,
            "incompatible": [],
            "incompatibleTruncated": False,
        }
        user = await create_test_user(client, csrf)
        client.cookies.clear()
        login = await client.post(
            "/api/auth/login",
            json={"email": user.values["email"], "password": password_value()},
        )
        assert login.status_code == HTTPStatus.OK, login.text
        assert (await client.get(path)).status_code == HTTPStatus.FORBIDDEN

    run_http_scenario(scenario)
