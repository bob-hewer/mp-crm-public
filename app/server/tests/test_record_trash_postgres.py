"""Trash preserves recoverable rows, then atomically purges only expired records."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from datetime import UTC, datetime, timedelta
from http import HTTPStatus
from typing import TYPE_CHECKING
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select, update

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordVersionChange
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import ExecutionContext, execution_context
from mp_crm.core.execution.i_job_repository import IJobRepository
from mp_crm.core.execution.models import RunResult
from mp_crm.core.identity.virtual_identities import VirtualIdentities
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.orm.database import Database
from mp_crm.orm.execution.tables import events, jobs
from mp_crm.records.errors import RecordNotFoundError, ValueValidationError
from mp_crm.records.lifecycle import TRASH_RETENTION
from mp_crm.records.reader import RecordReader
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import LEASE, WorkerHost
from mp_crm.workers.record_trash_cleanup import (
    TRASH_PURGE_BATCH,
    RecordTrashCleanupWorker,
)
from mp_crm.workers.record_trash_purge import TRASH_PURGE_HANDLER
from tests.execution_support import (
    OBJECT,
    ExpectedRollbackError,
    history,
    next_job,
    setup,
)
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario
from tests.value_assertions import nested_value

if TYPE_CHECKING:
    import httpx
    from dishka import AsyncContainer

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OLD_ARCHIVE_DATE = datetime(2020, 1, 1, tzinfo=UTC)


def maintenance() -> ExecutionContext:
    return ExecutionContext(
        SYSTEM_USER_ID, SYSTEM_USER_ID, uuid4(), origin="maintenance"
    )


async def drain_trash(container: AsyncContainer) -> None:
    """Run only retention claims, leaving user automation jobs for their tests."""
    await (await container.get(VirtualIdentities)).ensure_system()
    worker = await container.get(WorkerHost)
    uow = await container.get(IUnitOfWork)
    repository = await container.get(IJobRepository)
    database = await container.get(Database)

    async def once() -> RunResult:
        claim = await uow.execute(
            lambda: repository.claim((TRASH_PURGE_HANDLER,), uuid4(), LEASE)
        )
        if claim is not None:
            return await worker.execute_claim(claim)
        # A queued continuation may not yet be due, or a peer can hold its
        # row lock. Only the durable state can confirm that the drain is done.
        async with database.engine.connect() as connection:
            pending = (
                await connection.execute(
                    select(jobs.c.id, jobs.c.status)
                    .where(
                        jobs.c.handler == TRASH_PURGE_HANDLER.name,
                        jobs.c.status != "succeeded",
                    )
                    .limit(1)
                )
            ).first()
        if pending is None:
            return RunResult(None, "succeeded")
        status = "idle" if pending.status in {"queued", "running"} else pending.status
        return RunResult(pending.id, status)

    for _ in range(10_000):
        result = await next_job(once)
        job_id = result.job_id
        if job_id is None:
            return
        assert result.status in {"queued", "succeeded"}, (
            result,
            await uow.execute(lambda selected=job_id: repository.attempts(selected)),
        )
    pytest.fail("Retention failed to make bounded progress")


async def cleanup_trash(harness: IdentityHarness) -> None:
    await (await harness.container.get(RecordTrashCleanupWorker)).once()
    await drain_trash(harness.container)


async def set_trash_date(
    harness: IdentityHarness, record_id: UUID, deleted_at: datetime
) -> None:
    """Seed old archive history; production upgrade must leave it unchanged."""
    async with harness.database.engine.begin() as connection:
        await connection.execute(
            update(identity_table)
            .where(identity_table.c.id == record_id)
            .values(deleted_at=deleted_at)
        )


def test_http_delete_trash_acl_projection_restore_and_safe_archive_alias() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        response = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={
                "modelRevision": case.model_revision,
                "values": {"name": "Recover me"},
            },
        )
        assert response.status_code == HTTPStatus.CREATED, response.text
        row = response.json()
        url = f"/api/records/{BUSINESS}/{row['id']}"
        version = {
            "modelRevision": row["modelRevision"],
            "expectedVersion": row["version"],
        }
        assert (
            await client.post(
                url + "/delete", json=version, headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN
        deleted = await client.request(
            "DELETE", url, json=version, headers=case.admin_headers
        )
        assert deleted.status_code == HTTPStatus.OK, deleted.text
        assert deleted.json() == {"deleted": True}
        assert (
            await client.get(url, headers=case.admin_headers)
        ).status_code == HTTPStatus.NOT_FOUND
        trash_url = f"/api/records/{BUSINESS}/trash/query"
        assert (
            await client.post(trash_url, json={}, headers=case.member_headers)
        ).status_code == HTTPStatus.FORBIDDEN
        page = await client.post(trash_url, json={}, headers=case.admin_headers)
        assert page.status_code == HTTPStatus.OK, page.text
        assert page.json()["total"] == 1
        trashed = page.json()["items"][0]
        assert trashed["id"] == row["id"]
        assert (
            datetime.fromisoformat(trashed["purgeAt"])
            - datetime.fromisoformat(trashed["deletedAt"])
        ) == TRASH_RETENTION
        assert (
            await client.post(
                f"/api/records/{BUSINESS}/query", json={}, headers=case.admin_headers
            )
        ).json()["total"] == 0
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "name"),
        )
        await assign_test_role(harness, case)
        visible = await client.post(trash_url, json={}, headers=case.member_headers)
        assert visible.status_code == HTTPStatus.OK, visible.text
        assert "name" not in visible.json()["items"][0]["values"]
        restore_body = {
            "modelRevision": trashed["modelRevision"],
            "expectedVersion": trashed["version"],
        }
        assert (
            await client.post(
                url + "/restore", json=restore_body, headers=case.member_headers
            )
        ).status_code == HTTPStatus.FORBIDDEN
        restored = await client.post(
            url + "/restore", json=restore_body, headers=case.admin_headers
        )
        assert restored.status_code == HTTPStatus.OK, restored.text
        assert restored.json()["deletedAt"] is None
        assert (
            await client.post(trash_url, json={}, headers=case.admin_headers)
        ).json()["total"] == 0
        aliased = await client.post(
            url + "/archive",
            headers=case.admin_headers,
            json={
                "modelRevision": restored.json()["modelRevision"],
                "expectedVersion": restored.json()["version"],
            },
        )
        assert aliased.status_code == HTTPStatus.OK, aliased.text
        assert aliased.json()["deletedAt"] is not None
        rows = await history(harness, UUID(row["id"]))
        assert [item["type"] for item in rows] == [
            "record.create",
            "record.delete",
            "record.restore",
            "record.delete",
        ]

    run_http_scenario(scenario)


def test_delete_and_purge_rollback_and_two_cleanup_owners_do_not_repeat_events() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        reader = await harness.container.get(RecordReader)
        writer = await harness.container.get(RecordWriter)
        uow = await harness.container.get(IUnitOfWork)
        version = RecordVersionChange(item.version, item.model_revision)

        async def aborted_delete() -> None:
            await commands.delete(admin.id, OBJECT, item.id, version)
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await uow.execute(aborted_delete)
        assert (await reader.get(OBJECT, item.id)).deleted_at is None
        assert len(await history(harness, item.id)) == 1
        await commands.delete(admin.id, OBJECT, item.id, version)
        trashed = await reader.get(OBJECT, item.id, include_archived=True)
        await commands.delete(
            admin.id,
            OBJECT,
            item.id,
            RecordVersionChange(trashed.version, item.model_revision),
        )
        assert [entry["type"] for entry in await history(harness, item.id)] == [
            "record.create",
            "record.delete",
        ]
        with pytest.raises(RecordNotFoundError):
            await reader.get(OBJECT, item.id)
        with execution_context(maintenance()):
            assert not await writer.purge_expired(OBJECT, item.id)
        await set_trash_date(harness, item.id, OLD_ARCHIVE_DATE)

        async def aborted_purge() -> None:
            assert await writer.purge_expired(OBJECT, item.id)
            raise ExpectedRollbackError

        with execution_context(maintenance()), pytest.raises(ExpectedRollbackError):
            await uow.execute(aborted_purge)
        assert (
            await reader.get(OBJECT, item.id, include_archived=True)
        ).deleted_at == OLD_ARCHIVE_DATE
        other = create_container(harness.settings)
        try:
            first = await harness.container.get(RecordTrashCleanupWorker)
            second = await other.get(RecordTrashCleanupWorker)
            await asyncio.gather(first.once(), second.once())
            await second.once()
            await asyncio.gather(drain_trash(harness.container), drain_trash(other))
        finally:
            await other.close()
        with pytest.raises(RecordNotFoundError):
            await reader.get(OBJECT, item.id, include_archived=True)
        rows = await history(harness, item.id)
        assert [entry["type"] for entry in rows] == [
            "record.create",
            "record.delete",
            "record.purge",
        ]
        assert (
            nested_value(rows[-1], "context", "actorUserId"),
            nested_value(rows[-1], "context", "origin"),
            nested_value(rows[-1], "details", "before", "updatedBy"),
            datetime.fromisoformat(
                str(nested_value(rows[-1], "details", "before", "updatedAt"))
            ),
            datetime.fromisoformat(
                str(nested_value(rows[-1], "details", "before", "createdAt"))
            ),
        ) == (
            str(SYSTEM_USER_ID),
            "maintenance",
            str(admin.id),
            trashed.updated_at,
            item.created_at,
        )
        async with harness.database.engine.connect() as connection:
            payloads = (
                (
                    await connection.execute(
                        select(events.c.payload_json).where(
                            events.c.record_id == item.id
                        )
                    )
                )
                .scalars()
                .all()
            )
        assert len(payloads) == len(rows)
        assert json.loads(payloads[-1])["origin"] == "maintenance"
        assert all("values" not in json.loads(raw) for raw in payloads)

    run_identity_scenario(scenario)


def test_user_delete_never_purges_and_special_lifecycles_remain_separate() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        writer = await harness.container.get(RecordWriter)
        with execution_context(maintenance()), pytest.raises(ValueValidationError):
            await writer.delete("User", admin.id, admin.version)
        with (
            execution_context(
                ExecutionContext(admin.id, admin.id, uuid4(), origin="api")
            ),
            pytest.raises(ValueValidationError),
        ):
            await writer.purge_expired(OBJECT, item.id)

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    "offset", [timedelta(hours=1), timedelta(), -timedelta(days=1)]
)
def test_retention_boundary_uses_original_marker_and_db_clock(
    offset: timedelta,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, item = await setup(harness)
        async with harness.database.engine.begin() as connection:
            now = await connection.scalar(select(func.clock_timestamp()))
            assert isinstance(now, datetime)
        deleted = now - TRASH_RETENTION + offset
        await set_trash_date(harness, item.id, deleted)
        writer = await harness.container.get(RecordWriter)
        with execution_context(maintenance()):
            assert await writer.purge_expired(OBJECT, item.id) is (
                offset <= timedelta()
            )
        async with harness.database.engine.connect() as connection:
            remaining = await connection.scalar(
                select(identity_table.c.deleted_at).where(
                    identity_table.c.id == item.id
                )
            )
        assert remaining == (deleted if offset > timedelta() else None)

    run_identity_scenario(scenario)


def test_real_worker_once_restarts_purge_old_archive_and_preserve_active_restore() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin, item = await setup(harness)
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        await writer.delete(OBJECT, item.id, item.version)
        await set_trash_date(harness, item.id, OLD_ARCHIVE_DATE)
        survivor = await writer.create(OBJECT, {"name": "Restored"})
        await writer.delete(OBJECT, survivor.id, survivor.version)
        trashed = await reader.get(OBJECT, survivor.id, include_archived=True)
        await writer.restore(OBJECT, survivor.id, trashed.version, actor_id=admin.id)
        await (await harness.container.get(VirtualIdentities)).ensure_system()
        await harness.install_runtime()
        environment = {
            key: value
            for key, value in os.environ.items()
            if not key.startswith("MP_CRM_")
        }
        environment["MP_CRM_ENV"] = "test"
        environment["MP_CRM_DATABASE_URL"] = (
            harness.settings.database_url.get_secret_value()
        )
        environment["MP_CRM_CONFIGURATION_SOURCE_ROOT"] = str(
            harness.settings.configuration_source_root
        )

        def execute() -> subprocess.CompletedProcess[str]:
            return subprocess.run(  # noqa: S603 - fixed trusted installed module
                [sys.executable, "-m", "mp_crm.bootstrap.worker_cli", "--once"],
                env=environment,
                capture_output=True,
                text=True,
                timeout=25,
                check=False,
            )

        for index in range(2):
            result = await asyncio.to_thread(execute)
            assert result.returncode == 0, "Retention worker process failed"
            assert json.loads(result.stdout)["status"] == (
                "succeeded" if index == 0 else "idle"
            )
            assert (
                environment["MP_CRM_DATABASE_URL"] not in result.stdout + result.stderr
            )
        with pytest.raises(RecordNotFoundError):
            await reader.get(OBJECT, item.id, include_archived=True)
        assert (await reader.get(OBJECT, survivor.id)).deleted_at is None
        assert [row["type"] for row in await history(harness, item.id)].count(
            "record.purge"
        ) == 1

    run_identity_scenario(scenario, timeout=60)


def test_cleanup_has_a_fixed_batch_bound_and_resumes_remaining_old_rows() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, item = await setup(harness)
        writer = await harness.container.get(RecordWriter)
        rows = [
            item,
            *[
                await writer.create(OBJECT, {"name": str(index)})
                for index in range(TRASH_PURGE_BATCH)
            ],
        ]
        identities = tuple(row.id for row in rows)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id.in_(identities))
                .values(deleted_at=OLD_ARCHIVE_DATE)
            )
        first = await harness.container.get(RecordTrashCleanupWorker)
        await first.once()
        await drain_trash(harness.container)
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(identity_table)
                    .where(identity_table.c.id.in_(identities))
                )
                == 1
            )
        restarted = create_container(harness.settings)
        try:
            await (await restarted.get(RecordTrashCleanupWorker)).once()
            await drain_trash(restarted)
        finally:
            await restarted.close()
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(
                    select(func.count())
                    .select_from(identity_table)
                    .where(identity_table.c.id.in_(identities))
                )
                == 0
            )
            assert await connection.scalar(
                select(func.count())
                .select_from(events)
                .where(
                    events.c.record_id.in_(identities),
                    events.c.event_type == "record.purge",
                )
            ) == len(rows)

    run_identity_scenario(scenario, timeout=60)
