"""Bounded retention never turns a late retry into another command."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.core.access.models import Permission
from mp_crm.core.execution.replay_keys import REPLAY_RETENTION
from mp_crm.orm.execution.command_replay_repository import CommandReplayRepository
from mp_crm.orm.execution.schema import ExecutionSchema
from mp_crm.orm.execution.tables import SCHEMA_REVISION, command_replays, marker
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.records.errors import IdempotencyKeyExpiredError
from tests.replay_support import replay_key
from tests.test_access_postgres import BUSINESS, permission_rules, setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@dataclass
class MutableClock:
    value: datetime

    def now(self) -> datetime:
        return self.value


def test_schema_reinstall_preserves_stored_replay_expiry() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        created = datetime(2020, 1, 1, tzinfo=UTC)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                command_replays.insert().values(
                    actor_id=uuid4(),
                    operation="record.create",
                    idempotency_key="stored",
                    request_hash="0" * 64,
                    response_json="{}",
                    created_at=created,
                    expires_at=created + REPLAY_RETENTION,
                )
            )
        for _ in range(2):
            async with harness.database.engine.begin() as connection:
                assert await ExecutionSchema.install(connection) is False
                assert (
                    await connection.scalar(select(marker.c.revision))
                    == SCHEMA_REVISION
                )
                assert (
                    await connection.scalar(select(command_replays.c.expires_at))
                    == created + REPLAY_RETENTION
                )
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = CommandReplayRepository(uow, MutableClock(datetime.now(UTC)))
        assert await uow.execute(repository.purge_expired) == 1

    run_identity_scenario(scenario)


def test_legacy_replay_expires_once_and_missing_opaque_keys_never_execute() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = uuid4()
        clock = MutableClock(datetime.now(UTC))
        expiry = clock.now() + timedelta(hours=1)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = CommandReplayRepository(uow, clock)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                command_replays.insert().values(
                    actor_id=actor,
                    operation="record.create",
                    idempotency_key="old-key",
                    request_hash="0" * 64,
                    response_json='{"id":"original"}',
                    expires_at=expiry,
                )
            )

        async def replay() -> tuple[str, dict[str, object]] | None:
            await repository.lock(actor, "record.create", "old-key")
            return await repository.get(actor, "record.create", "old-key")

        assert await uow.execute(replay) == ("0" * 64, {"id": "original"})
        with pytest.raises(IdempotencyKeyExpiredError):
            await uow.execute(
                lambda: repository.lock(actor, "record.create", "unknown-old-key")
            )
        clock.value = expiry
        with pytest.raises(IdempotencyKeyExpiredError):
            await uow.execute(replay)
        assert await uow.execute(repository.purge_expired) == 1
        with pytest.raises(IdempotencyKeyExpiredError):
            await uow.execute(replay)

    run_identity_scenario(scenario)


def test_expired_versioned_key_rejects_concurrent_retry_before_and_after_purge() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        actor = uuid4()
        clock = MutableClock(datetime.now(UTC).replace(microsecond=0))
        key = replay_key("expiring", issued_at=clock.now())
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = CommandReplayRepository(uow, clock)

        async def create() -> None:
            await repository.lock(actor, "record.create", key)
            await repository.save(
                actor, "record.create", key, "0" * 64, {"id": "original"}
            )

        await uow.execute(create)
        clock.value += REPLAY_RETENTION

        async def late() -> None:
            await uow.execute(lambda: repository.lock(actor, "record.create", key))

        async def assert_rejected() -> None:
            outcomes = await asyncio.gather(
                *(late() for _ in range(3)), return_exceptions=True
            )
            assert all(
                isinstance(outcome, IdempotencyKeyExpiredError) for outcome in outcomes
            )

        await assert_rejected()

        async def cancelled_cleanup() -> None:
            assert await repository.purge_expired() == 1
            raise asyncio.CancelledError

        with pytest.raises(asyncio.CancelledError):
            await uow.execute(cancelled_cleanup)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count()).select_from(command_replays)
                )
                == 1
            )
        assert await uow.execute(repository.purge_expired) == 1
        assert await uow.execute(repository.purge_expired) == 0
        await assert_rejected()

    run_identity_scenario(scenario)


def test_cleanup_is_bounded_and_skips_rows_locked_by_another_transaction() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor = uuid4()
        now = datetime.now(UTC)
        expired = now - timedelta(seconds=1)
        uow = await harness.container.get(SqlAlchemyUnitOfWork)
        repository = CommandReplayRepository(uow, MutableClock(now))
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                command_replays.insert(),
                [
                    {
                        "actor_id": actor,
                        "operation": "record.create",
                        "idempotency_key": key,
                        "request_hash": "0" * 64,
                        "response_json": "{}",
                        "expires_at": expiry,
                    }
                    for key, expiry in (
                        ("locked", expired),
                        ("other", expired),
                        ("live", now + REPLAY_RETENTION),
                    )
                ],
            )
        async with harness.database.engine.begin() as holder:
            await holder.execute(
                select(command_replays)
                .where(command_replays.c.idempotency_key == "locked")
                .with_for_update()
            )
            async with asyncio.timeout(2):
                assert await uow.execute(lambda: repository.purge_expired(1)) == 1
            assert await uow.execute(lambda: repository.purge_expired(1)) == 0
        assert await uow.execute(lambda: repository.purge_expired(1)) == 1
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.execute(select(command_replays.c.idempotency_key))
            ).scalars().all() == ["live"]

    run_identity_scenario(scenario)


def test_http_expired_keys_cannot_create_and_policy_fences_replay() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        path = f"/api/records/{BUSINESS}"
        body = {"modelRevision": case.model_revision, "values": {"name": "One"}}
        now = datetime.now(UTC)
        for key, status in (
            ("opaque-new-key", HTTPStatus.CONFLICT),
            (
                replay_key("expired", issued_at=now - REPLAY_RETENTION),
                HTTPStatus.CONFLICT,
            ),
            (
                replay_key("future", issued_at=now + timedelta(minutes=6)),
                HTTPStatus.UNPROCESSABLE_CONTENT,
            ),
        ):
            response = await client.post(
                path, headers=case.admin_headers | {"Idempotency-Key": key}, json=body
            )
            assert response.status_code == status, response.text
            if status == HTTPStatus.CONFLICT:
                assert response.json()["error"]["code"] == "IDEMPOTENCY_KEY_EXPIRED"
                assert response.json()["error"]["humanCode"] == "W306"
        valid = case.admin_headers | {"Idempotency-Key": replay_key("policy-fence")}
        first = await client.post(path, headers=valid, json=body)
        assert first.status_code == HTTPStatus.CREATED, first.text
        await permission_rules(harness, case, Permission(BUSINESS, "read", "all"))
        changed = await client.post(path, headers=valid, json=body)
        assert changed.status_code == HTTPStatus.CONFLICT, changed.text
        assert changed.json()["error"]["code"] == "CONFLICT"
        page = await client.post(path + "/query", headers=case.admin_headers, json={})
        assert page.json()["total"] == 1

    run_http_scenario(scenario)
