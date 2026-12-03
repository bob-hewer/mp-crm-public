"""Runtime contact exceptions are deployment evidence, not writable input."""

from __future__ import annotations

from contextlib import AsyncExitStack
from typing import TYPE_CHECKING
from uuid import UUID

import httpx
import pytest
from sqlalchemy import delete, select, text

from mp_crm.bootstrap.application import create_app
from mp_crm.bootstrap.publisher_cli import create_publisher_app
from mp_crm.bootstrap.worker_cli import run_worker
from mp_crm.orm.configuration.phone_defaults import phone_defaults
from mp_crm.orm.contact_field_upgrade import contact_issues, contact_upgrade_marker
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import apply
from tests.test_database_roles_postgres import denied, run_roles_scenario

if TYPE_CHECKING:
    from pathlib import Path

    from tests.test_database_roles_postgres import RoleHarness

pytestmark = pytest.mark.integration


def test_runtime_can_resolve_and_report_but_cannot_forge_contact_receipts() -> None:
    async def scenario(case: RoleHarness) -> None:
        async with case.runtime.engine.begin() as connection:
            for table in (contact_issues, contact_upgrade_marker, phone_defaults):
                await connection.execute(select(table))
            await connection.execute(
                select(contact_issues).with_for_update(
                    of=contact_issues, skip_locked=True
                )
            )
            await connection.execute(
                text(
                    "UPDATE mp_contact_field_issue SET resolved=resolved, "
                    "reported=reported, task_id=task_id"
                )
            )
        for statement in (
            "UPDATE mp_contact_field_issue SET value_hash=value_hash",
            "UPDATE mp_contact_field_issue SET field_id=field_id",
            "UPDATE mp_contact_field_issue SET record_id=record_id",
            "INSERT INTO mp_contact_field_issue DEFAULT VALUES",
            "DELETE FROM mp_contact_field_issue",
            "DELETE FROM mp_contact_field_upgrade",
        ):
            await denied(case.runtime, statement)

    run_roles_scenario(scenario)


def test_publisher_starts_before_runtime_worker_reports_contact_issues(
    tmp_path: Path,
) -> None:
    async def scenario(case: RoleHarness) -> None:
        admin = await case.owner.bootstrap()
        await apply(
            case.owner,
            {
                "formatVersion": 2,
                "key": "StartupContact",
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text"},
                    "email": {"type": "short_text"},
                },
            },
        )
        writer = await case.owner.container.get(RecordWriter)
        record = await writer.create(
            "StartupContact",
            {"name": "Preserved", "email": "not an email"},
            actor_id=admin.id,
        )
        async with case.owner.database.engine.begin() as connection:
            await connection.execute(delete(contact_upgrade_marker))
        await case.install_runtime(tmp_path)

        async def issue_state() -> tuple[bool, UUID | None]:
            async with case.runtime.engine.connect() as connection:
                row = (
                    await connection.execute(
                        select(
                            contact_issues.c.reported, contact_issues.c.task_id
                        ).where(contact_issues.c.record_id == record.id)
                    )
                ).one()
                return row.reported, row.task_id

        assert await issue_state() == (False, None)
        publisher = create_publisher_app(case.publisher_settings)
        case.runtime_settings.publisher_url = "http://publisher.internal"
        api = create_app(case.runtime_settings)
        async with AsyncExitStack() as stack:
            # Match Compose ordering, with real restricted PostgreSQL logins.
            for app in (publisher, api):
                await stack.enter_async_context(app.router.lifespan_context(app))
                async with httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=app),
                    base_url="http://testserver",
                    trust_env=False,
                ) as client:
                    response = await client.get("/api/health/ready")
                    assert response.is_success, response.text
                    assert response.json()["status"] == "ok"
            assert await issue_state() == (False, None)

            # The existing worker lane creates the report, not HTTP startup.
            assert (
                await run_worker(case.runtime_settings, once=True, poll_seconds=1) == 0
            )
            reported, task_id = await issue_state()
            assert reported is True
            assert isinstance(task_id, UUID)
            reader = await case.owner.container.get(RecordReader)
            task = await reader.get("Task", task_id)
            assert str(record.id) in str(task.values["description"])
            assert (await reader.get("StartupContact", record.id)).values[
                "email"
            ] == "not an email"
            assert (
                await run_worker(case.runtime_settings, once=True, poll_seconds=1) == 0
            )
            assert await issue_state() == (True, task_id)
        await denied(
            case.publisher,
            "SELECT id FROM mp_contact_field_issue FOR UPDATE SKIP LOCKED",
        )

    run_roles_scenario(scenario)
