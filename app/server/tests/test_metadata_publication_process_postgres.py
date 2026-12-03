"""P7 process death: model consistency, rollback and deterministic retry."""

from __future__ import annotations

import asyncio
import json
import os
import signal
import subprocess
import sys
from contextlib import asynccontextmanager, suppress
from copy import deepcopy
from typing import TYPE_CHECKING, cast

import pytest
from sqlalchemy import inspect, select, text

from mp_crm.bootstrap.container import create_container
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.execution.tables import audit
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from tests.test_identity_postgres import run_identity_scenario
from tests.test_schema_evolution_postgres import (
    apply_test_definitions,
    business_definition,
)

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator, Callable
    from pathlib import Path

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PROCESS_SECONDS = 25


def kill(pid: int) -> None:
    with suppress(ProcessLookupError):
        os.kill(pid, signal.SIGTERM if sys.platform == "win32" else signal.SIGKILL)


async def line(process: subprocess.Popen[str]) -> dict[str, object]:
    assert process.stdout is not None
    value = await asyncio.wait_for(
        asyncio.to_thread(process.stdout.readline), PROCESS_SECONDS
    )
    if not value:
        assert process.stderr is not None
        pytest.fail(await asyncio.to_thread(process.stderr.read))
    return cast("dict[str, object]", json.loads(value))


@asynccontextmanager
async def child(
    config: Path, point: str
) -> AsyncGenerator[tuple[subprocess.Popen[str], int]]:
    process = await asyncio.to_thread(
        subprocess.Popen,
        [
            sys.executable,
            "-u",
            "-m",
            "tests.metadata_publication_process",
            "--config",
            str(config),
            "--point",
            point,
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    )
    pid: int | None = None
    try:
        pid = int(str((await line(process))["ready"]))
        assert pid > 0
        yield process, pid
    finally:
        if process.poll() is None:
            if pid is None:
                process.kill()
            else:
                kill(pid)
            await asyncio.to_thread(process.wait, 10)
        for stream in (process.stdout, process.stderr):
            if stream is not None:
                stream.close()


async def restart(config: Path) -> dict[str, object]:
    async with child(config, "none") as (process, _):
        result = await line(process)
        _, errors = await asyncio.to_thread(
            process.communicate, timeout=PROCESS_SECONDS
        )
        assert process.returncode == 0, errors
        return result


async def seed_additional_rows(harness: IdentityHarness, count: int) -> None:
    if count == 1:
        return
    async with harness.database.engine.begin() as connection:
        definition = await (await harness.container.get(Registry)).get(
            connection, "SchemaExample"
        )
        table = connection.dialect.identifier_preparer.format_table(
            record_table(definition)
        )
        await connection.execute(
            text(
                "INSERT INTO record_identity "
                "(id, object_id, version, created_at, updated_at) "
                "SELECT md5('publication:' || i)::uuid, CAST(:object AS uuid), 1, "
                "'2026-01-01'::timestamptz, '2026-01-01'::timestamptz "
                "FROM generate_series(1, :count - 1) AS i"
            ),
            {"object": definition.id, "count": count},
        )
        await connection.execute(
            text(
                "INSERT INTO " + table + " (record_id, name, quantity) "
                "SELECT md5('publication:' || i)::uuid, 'Preserved ' || i, i "
                "FROM generate_series(1, :count - 1) AS i"
            ),
            {"count": count},
        )


async def stored_rows(harness: IdentityHarness) -> tuple[tuple[object, ...], ...]:
    async with harness.database.engine.connect() as connection:
        definition = await (await harness.container.get(Registry)).get(
            connection, "SchemaExample"
        )
        table = record_table(definition)
        return tuple(
            tuple(row)
            for row in await connection.execute(
                select(table.c.record_id, table.c.name, table.c.quantity).order_by(
                    table.c.record_id
                )
            )
        )


async def assert_backfill_state(
    harness: IdentityHarness, count: int, *, committed: bool
) -> None:
    async with harness.database.engine.connect() as connection:
        definition = await (await harness.container.get(Registry)).get(
            connection, "SchemaExample"
        )
        versions = (
            (
                await connection.execute(
                    select(identity_table.c.version).where(
                        identity_table.c.object_id == definition.id
                    )
                )
            )
            .scalars()
            .all()
        )
        assert versions == [2 if committed else 1] * count
        if committed:
            assert (
                await connection.execute(select(record_table(definition).c.added))
            ).scalars().all() == [7] * count


@pytest.mark.parametrize(
    ("point", "count"),
    [
        ("before_prepare", 1),
        ("after_prepare", 1),
        ("after_ddl", 1),
        ("before_commit", 1),
        ("after_commit", 1),
        ("after_ddl", 10_000),
    ],
)
def test_killed_publication_restarts_without_mixed_model(  # noqa: PLR0915 - one crash/observe/retry lifecycle.
    point: str,
    count: int,
    tmp_path: Path,
    record_property: Callable[[str, object], None],
) -> None:
    async def scenario(harness: IdentityHarness) -> None:  # noqa: PLR0915 - same lifecycle on one isolated schema.
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, business_definition())
        writer = await harness.container.get(RecordWriter)
        row = await writer.create("SchemaExample", {"name": "Preserved", "quantity": 5})
        await seed_additional_rows(harness, count)
        original_rows = await stored_rows(harness)
        assert len(original_rows) == count
        service = await harness.container.get(ConfigurationAdministration)
        before = await service.export(admin.id)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        entity = next(
            item
            for item in cast("list[dict[str, object]]", candidate["entities"])
            if item["key"] == "SchemaExample"
        )
        cast("dict[str, object]", entity["fields"])["added"] = {
            "type": "integer",
            "defaultValue": 7,
        }
        candidate["navigation"] = []
        path = tmp_path / "candidate.json"
        path.write_text(json.dumps(candidate), encoding="utf-8")
        config = tmp_path / "process.json"
        config.write_text(
            json.dumps(
                {
                    "settings": {
                        "env": "test",
                        "database_url": (
                            harness.settings.database_url.get_secret_value()
                        ),
                        "file_storage_root": str(harness.settings.file_storage_root),
                        "configuration_source_root": str(
                            harness.settings.configuration_source_root
                        ),
                    },
                    "actor": str(admin.id),
                    "candidate": str(path),
                }
            ),
            encoding="utf-8",
        )
        reader = await harness.container.get(RecordReader)
        uow = await harness.container.get(IUnitOfWork)

        async def pinned() -> tuple[bool, object]:
            current = await reader.get("SchemaExample", row.id)
            bundle = await service.export(admin.id)
            source = next(
                item
                for item in cast(
                    "list[dict[str, object]]",
                    cast("dict[str, object]", bundle["bundle"])["entities"],
                )
                if item["key"] == "SchemaExample"
            )
            has_field = "added" in cast("dict[str, object]", source["fields"])
            assert ("added" in current.values) is has_field
            assert current.values["quantity"] == row.values["quantity"]
            return has_field, current.values.get("added")

        async with child(config, point) as (process, pid):
            assert await line(process) == {"paused": point, "pid": pid}
            pending = asyncio.create_task(uow.execute(pinned, read=True))
            await asyncio.sleep(0.05)
            if point != "after_commit":
                assert not pending.done()
            kill(pid)
            code = await asyncio.to_thread(process.wait, 10)
            assert code != 0
            observation = await asyncio.wait_for(pending, PROCESS_SECONDS)
        committed = point == "after_commit"
        assert observation == ((True, 7) if committed else (False, None))
        assert await stored_rows(harness) == original_rows
        await assert_backfill_state(harness, count, committed=committed)
        fresh = create_container(harness.settings)
        try:
            exported = await (await fresh.get(ConfigurationAdministration)).export(
                admin.id
            )
            assert (
                exported == before if not committed else exported["bundle"] == candidate
            )
        finally:
            await fresh.close()
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, "SchemaExample")
            columns = await connection.run_sync(
                lambda sync: inspect(sync).get_columns(record_table(definition).name)
            )
            assert ("added" in {column["name"] for column in columns}) is committed
        result = await restart(config)
        assert result["changed"] is (not committed)
        assert (await restart(config))["changed"] is False
        assert await uow.execute(pinned, read=True) == (True, 7)
        assert await stored_rows(harness) == original_rows
        await assert_backfill_state(harness, count, committed=True)
        async with harness.database.engine.connect() as connection:
            changes = list(
                (
                    await connection.execute(
                        select(audit.c.details_json).where(
                            audit.c.event_type == "configuration.publish"
                        )
                    )
                ).scalars()
            )
        assert len(changes) == 1
        record_property("kill_point", point)
        record_property("records", count)
        record_property("child_exit_code", code)
        record_property("old_or_committed_snapshot", observation)
        record_property("retry_revision", result["revision"])

    run_identity_scenario(scenario, timeout=120)
