"""PostgreSQL round-trip regressions for task creation and shared table fences."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from unittest.mock import patch

import pytest
from sqlalchemy import event, text

from mp_crm.orm.calculations import task_deadlines
from mp_crm.orm.calculations.operation_locks import (
    _table_fences,  # pyright: ignore[reportPrivateUsage]
)
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.records.registry import Registry
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_table_fences_lock_known_tables_in_one_ordered_statement() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        registry = await harness.container.get(Registry)
        statements: list[str] = []

        def capture(
            _conn: object, _cursor: object, statement: str, *_args: object
        ) -> None:
            if statement.startswith("LOCK TABLE"):
                statements.append(statement)

        engine = harness.database.engine.sync_engine
        event.listen(engine, "before_cursor_execute", capture)
        try:
            for read, mode, native in (
                (True, "SHARE", "ShareLock"),
                (False, "ROW EXCLUSIVE", "RowExclusiveLock"),
            ):
                statements.clear()
                async with harness.database.session_factory.begin() as session:
                    catalogue = await registry.catalogue(session)
                    await _table_fences(
                        session,
                        registry,
                        catalogue,
                        {"TaskList", "Missing", "Task"},
                        read=read,
                    )
                    assert statements == [
                        f'LOCK TABLE "record_Task", "record_TaskList" IN {mode} MODE'
                    ]
                    held = await session.execute(
                        text(
                            "SELECT c.relname FROM pg_locks l "
                            "JOIN pg_class c ON l.relation=c.oid "
                            "WHERE l.pid=pg_backend_pid() "
                            "AND l.granted AND l.mode=:mode "
                            "AND c.relnamespace=current_schema()::regnamespace"
                        ),
                        {"mode": native},
                    )
                    assert {"record_Task", "record_TaskList"} <= set(held.scalars())
        finally:
            event.remove(engine, "before_cursor_execute", capture)

    run_identity_scenario(scenario)


def test_create_with_empty_relations_skips_target_visibility_reads() -> None:
    async def scenario(client: httpx.AsyncClient, _harness: IdentityHarness) -> None:
        csrf, _owner = await login_client(client)
        metadata = (await client.get("/api/metadata/objects/Task")).json()
        with (
            patch.object(
                RelationRepository,
                "active_current",
                autospec=True,
                side_effect=RelationRepository.active_current,
            ) as active,
            patch.object(
                task_deadlines,
                "schedule_rows",
                autospec=True,
                side_effect=task_deadlines.schedule_rows,
            ) as graph,
        ):
            response = await client.post(
                "/api/records/Task",
                headers={"X-CSRF-Token": csrf},
                json={
                    "modelRevision": metadata["modelRevision"],
                    "values": {
                        "name": "Simple task",
                        "predecessors": [],
                        "successors": [],
                        "requestedResources": [],
                        "requestedPerformers": [],
                    },
                },
            )
            assert response.status_code == HTTPStatus.CREATED, response.text
            graph.assert_not_awaited()
            assert not {args.args[1].field for args in active.await_args_list} & {
                "requestedResources",
                "requestedPerformers",
                "predecessors",
                "successors",
            }
            child = await client.post(
                "/api/records/Task",
                headers={"X-CSRF-Token": csrf},
                json={
                    "modelRevision": metadata["modelRevision"],
                    "values": {"name": "Linked child", "parent": response.json()["id"]},
                },
            )
            assert child.status_code == HTTPStatus.CREATED, child.text
            graph.assert_awaited()

    run_http_scenario(scenario)
