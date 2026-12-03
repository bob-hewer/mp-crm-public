"""P6 actual pg_dump/pg_restore, immutable receipts and the same external ledger."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
from contextlib import closing, contextmanager
from dataclasses import dataclass
from importlib.metadata import version
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import psycopg
import pytest
from psycopg import sql
from sqlalchemy import func, select, text, update
from sqlalchemy.engine import make_url

from mp_crm.bootstrap.container import create_container
from mp_crm.core.config import Settings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.product_version import product_version
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.orm.database import Database
from mp_crm.orm.deployment_state import STATE
from mp_crm.orm.execution.tables import (
    SCHEMA_REVISION,
    attempts,
    jobs,
    marker,
)
from mp_crm.orm.workflows.tables import runs, steps
from mp_crm.records.reader import RecordReader
from tests.execution_support import OBJECT
from tests.test_identity_postgres import IdentityHarness, run_identity_scenario
from tests.test_metadata_prototypes_postgres import publish
from tests.test_workflow_publication_validation_postgres import snapshot
from tests.test_workflow_recovery_process_postgres import prepare, terminate
from tests.workflow_recovery_receiver import Receiver

if TYPE_CHECKING:
    from collections.abc import Callable, Generator
    from uuid import UUID

pytestmark = pytest.mark.integration
PROCESS_SECONDS = 35
EXPECTED_RECORDS = 2
CHECKPOINT_FORMAT = 2
_POSTGRES_CONTAINER = os.environ.get("MP_CRM_TEST_POSTGRES_CONTAINER")


@pytest.fixture
def restore_files(tmp_path: Path) -> Generator[Path]:
    with TemporaryDirectory(prefix="p6-restore-", dir=tmp_path) as directory:
        yield Path(directory)


@dataclass(frozen=True)
class Databases:
    source: str
    restored: str
    mismatch: str


@contextmanager
def databases(raw_url: str) -> Generator[Databases]:
    base = make_url(raw_url).difference_update_query(("options",))
    prefix = "p6_dump_" + uuid4().hex
    names = [prefix + suffix for suffix in ("_source", "_restored", "_mismatch")]
    created: list[str] = []
    with psycopg.connect(
        base.set(drivername="postgresql", database="postgres").render_as_string(
            hide_password=False
        ),
        autocommit=True,
    ) as owner:
        try:
            for name in names:
                owner.execute(
                    sql.SQL("CREATE DATABASE {}").format(sql.Identifier(name))
                )
                created.append(name)
            yield Databases(
                *(
                    base.set(database=name).render_as_string(hide_password=False)
                    for name in names
                )
            )
        finally:
            for name in reversed(created):
                assert name.startswith(prefix + "_")
                assert owner.execute(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname=%s", (name,)
                ).fetchone() == (0,)
                owner.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(name)))
            assert owner.execute(
                "SELECT count(*) FROM pg_database WHERE datname=ANY(%s)", (names,)
            ).fetchone() == (0,)


def source_fingerprint(root: Path) -> str:
    files = {
        path.relative_to(root).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
        for path in root.rglob("*.json")
    }
    assert ".applied.json" in files
    assert any(path.startswith(".applied/") for path in files)
    return hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()


def pg_tool(container: str, *arguments: str, data: bytes | None = None) -> bytes:
    command = ["docker", "exec"]
    if data is not None:
        command.append("-i")
    result = subprocess.run(  # noqa: S603 - exact tool/arguments against explicitly configured disposable PG.
        [*command, container, *arguments],
        input=data,
        capture_output=True,
        check=False,
        timeout=PROCESS_SECONDS,
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    )
    assert result.returncode == 0, result.stderr.decode()
    return result.stdout


async def entrypoint(config: Path, mode: str) -> tuple[int, str, str]:
    process = await asyncio.to_thread(
        subprocess.Popen,
        [
            sys.executable,
            "-u",
            "-m",
            "tests.workflow_restore_process",
            "--config",
            str(config),
            "--mode",
            mode,
        ],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
    )
    pid: int | None = None
    try:
        assert process.stdout is not None
        ready = await asyncio.wait_for(
            asyncio.to_thread(process.stdout.readline), PROCESS_SECONDS
        )
        assert ready
        pid = int(json.loads(ready)["ready"])
        assert pid > 0
        output, errors = await asyncio.to_thread(
            process.communicate, timeout=PROCESS_SECONDS
        )
        assert process.returncode is not None
        return process.returncode, output, errors
    finally:
        if process.poll() is None:
            if pid is None:
                process.kill()
            else:
                terminate(pid)
            await asyncio.to_thread(process.wait, 10)
        for stream in (process.stdout, process.stderr):
            if stream is not None:
                stream.close()


async def successful_entrypoint(config: Path, mode: str) -> dict[str, object]:
    code, output, errors = await entrypoint(config, mode)
    assert code == 0, errors
    return cast("dict[str, object]", json.loads(output))


async def drain(config: Path) -> None:
    for _ in range(12):
        result = await successful_entrypoint(config, "worker")
        if result["status"] == "idle":
            return
        assert result["status"] == "succeeded"
    pytest.fail("Fresh worker entry points did not drain the restored workflow")


async def receipt_bytes(harness: IdentityHarness) -> tuple[str, ...]:
    async with harness.database.engine.connect() as connection:
        return tuple(
            await connection.scalars(
                text(
                    "SELECT row_to_json(c)::text FROM mp_deployment_contract c "
                    "ORDER BY version"
                )
            )
        )


async def assert_finished(harness: IdentityHarness, actor: UUID, run_id: UUID) -> None:
    result = await (await harness.container.get(WorkflowExecutions)).get(actor, run_id)
    assert result["status"] == "succeeded"
    assert (
        await (await harness.container.get(RecordReader)).count(OBJECT)
        == EXPECTED_RECORDS
    )
    async with harness.database.engine.connect() as connection:
        assert (
            await connection.scalar(
                select(func.count())
                .select_from(jobs)
                .where(jobs.c.status.in_(("queued", "running")))
            )
            == 0
        )
        assert (
            await connection.scalar(
                select(func.count())
                .select_from(attempts)
                .where(attempts.c.ended_at.is_(None))
            )
            == 0
        )


async def verify_reinstall(
    harness: IdentityHarness, config: Path, receipts: tuple[str, ...]
) -> None:
    async with harness.database.engine.connect() as connection:
        before = await connection.run_sync(snapshot)
    result = await successful_entrypoint(config, "install")
    assert result["version"] == product_version(version("mp-crm-server"))
    assert result["administratorCreated"] is False
    async with harness.database.engine.connect() as connection:
        assert await connection.scalar(select(marker.c.revision)) == SCHEMA_REVISION
        assert await connection.run_sync(snapshot) == before
    assert await receipt_bytes(harness) == receipts


def restored_config(source: Path, target_url: str, root: Path) -> tuple[Settings, Path]:
    root.mkdir()
    raw = json.loads(source.read_text(encoding="utf-8"))
    base = make_url(str(raw["database_url"]))
    raw["database_url"] = base.set(
        database=make_url(target_url).database
    ).render_as_string(hide_password=False)
    raw["file_storage_root"] = str(root)
    original = raw["configuration_source_root"]
    raw["configuration_source_root"] = str(root / "configuration")
    shutil.copytree(original, raw["configuration_source_root"])
    path = root / "process.json"
    path.write_text(json.dumps(raw), encoding="utf-8")
    return Settings.model_validate(raw), path


def test_real_dump_restore_resumes_one_effect_with_matching_artifacts(  # noqa: PLR0915 - one snapshot/reinstall/restore/negative/replay lifecycle.
    restore_files: Path,
    monkeypatch: pytest.MonkeyPatch,
    record_property: Callable[[str, object], None],
) -> None:
    raw_url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    container = _POSTGRES_CONTAINER
    if raw_url is None or container is None:
        pytest.skip("Explicit disposable PostgreSQL URL and container are required")
    with databases(raw_url) as targets:
        monkeypatch.setenv("MP_CRM_TEST_DATABASE_URL", targets.source)

        async def scenario(harness: IdentityHarness) -> None:  # noqa: PLR0915 - same lifecycle on three isolated databases.
            receiver = Receiver(restore_files / "external-ledger.sqlite")
            with receiver.serve() as origin:
                actor, run, config = await prepare(harness, origin)
                await successful_entrypoint(config, "install")
                service = await harness.container.get(ConfigurationAdministration)
                exported = await service.export(actor.id)
                await publish(service, actor.id, exported["bundle"])
                assert harness.settings.configuration_source_root is not None
                artifact_hash = source_fingerprint(
                    harness.settings.configuration_source_root
                )
                async with harness.database.engine.begin() as connection:
                    saved = await connection.run_sync(snapshot)
                    checkpoint = await connection.scalar(
                        select(runs.c.checkpoint_json).where(runs.c.id == run.id)
                    )
                assert isinstance(checkpoint, str)
                state = json.loads(checkpoint)
                assert state["format_version"] == CHECKPOINT_FORMAT
                assert state["version_id"] == str(run.version_id)
                assert '"graph"' not in checkpoint
                receipts = await receipt_bytes(harness)
                source_name = make_url(targets.source).database
                user = make_url(targets.source).username
                assert source_name is not None
                assert user is not None
                archive = await asyncio.to_thread(
                    pg_tool,
                    container,
                    "pg_dump",
                    "-U",
                    user,
                    "-Fc",
                    "--no-owner",
                    "--no-privileges",
                    "-d",
                    source_name,
                )
                assert archive.startswith(b"PGDMP")
                archive_path = restore_files / "pending-workflow.dump"
                archive_path.write_bytes(archive)
                await verify_reinstall(harness, config, receipts)
                await drain(config)
                await assert_finished(harness, actor.id, run.id)
                assert receiver.counts() == (1, 1)
                with closing(sqlite3.connect(receiver.ledger)) as ledger:
                    original_effect = ledger.execute(
                        "SELECT key,attempts FROM effects"
                    ).fetchone()
                async with harness.database.engine.connect() as connection:
                    transition = await connection.scalar(
                        select(steps.c.transition).where(
                            steps.c.run_id == run.id, steps.c.node_kind == "http"
                        )
                    )
                assert original_effect == (f"workflow-http:{run.id}:{transition}", 1)

                for target_url, mismatch in (
                    (targets.mismatch, True),
                    (targets.restored, False),
                ):
                    name = make_url(target_url).database
                    assert name is not None
                    await asyncio.to_thread(
                        pg_tool,
                        container,
                        "pg_restore",
                        "-U",
                        user,
                        "--exit-on-error",
                        "--no-owner",
                        "--no-privileges",
                        "-d",
                        name,
                        data=archive_path.read_bytes(),
                    )
                    settings, target_config = restored_config(
                        config, target_url, restore_files / name
                    )
                    restored = create_container(settings)
                    try:
                        database = await restored.get(Database)
                        target = IdentityHarness(settings, restored, database)
                        async with database.engine.connect() as connection:
                            assert await connection.run_sync(snapshot) == saved
                        assert await receipt_bytes(target) == receipts
                        assert settings.configuration_source_root is not None
                        assert (
                            source_fingerprint(settings.configuration_source_root)
                            == artifact_hash
                        )
                        if mismatch:
                            async with database.engine.begin() as connection:
                                await connection.execute(
                                    update(STATE).values(factory_digest="mismatch")
                                )
                                rejected = await connection.run_sync(snapshot)
                            code, _, errors = await entrypoint(target_config, "worker")
                            assert code != 0
                            assert "Installed deployment does not match" in errors
                            record_property("mismatched_artifact_exit_code", code)
                            async with database.engine.connect() as connection:
                                assert await connection.run_sync(snapshot) == rejected
                            assert receiver.counts() == (1, 1)
                            continue
                        await verify_reinstall(target, target_config, receipts)
                        await drain(target_config)
                        await assert_finished(target, actor.id, run.id)
                        assert receiver.counts() == (1, 2)
                        with closing(sqlite3.connect(receiver.ledger)) as ledger:
                            assert ledger.execute(
                                "SELECT key,attempts FROM effects"
                            ).fetchone() == (original_effect[0], 2)
                        for _ in range(2):
                            assert (
                                await successful_entrypoint(target_config, "worker")
                            )["status"] == "idle"
                        assert receiver.counts() == (1, 2)
                        assert await receipt_bytes(target) == receipts
                    finally:
                        await restored.close()
                record_property(
                    "databases",
                    [
                        make_url(value).database
                        for value in (
                            targets.source,
                            targets.restored,
                            targets.mismatch,
                        )
                    ],
                )
                record_property("pg_dump_sha256", hashlib.sha256(archive).hexdigest())
                record_property("pg_dump_bytes", len(archive))
                record_property("source_artifact_sha256", artifact_hash)
                record_property(
                    "immutable_receipt_sha256",
                    hashlib.sha256("".join(receipts).encode()).hexdigest(),
                )
                record_property(
                    "pending_checkpoint_sha256",
                    hashlib.sha256(checkpoint.encode()).hexdigest(),
                )
                record_property(
                    "all_table_rows_sha256",
                    hashlib.sha256(
                        json.dumps(saved, sort_keys=True).encode()
                    ).hexdigest(),
                )
                record_property("queue_revision", SCHEMA_REVISION)
                record_property("logical_effect_key", original_effect[0])
                record_property("logical_effects_http_attempts", receiver.counts())
                record_property(
                    "versions",
                    {
                        "binary": product_version(version("mp-crm-server")),
                        "python": sys.version.split()[0],
                        "server": pg_tool(
                            container,
                            "psql",
                            "-U",
                            user,
                            "-d",
                            source_name,
                            "-Atc",
                            "SHOW server_version",
                        )
                        .decode()
                        .strip(),
                        "dump": pg_tool(container, "pg_dump", "--version")
                        .decode()
                        .strip(),
                        "restore": pg_tool(container, "pg_restore", "--version")
                        .decode()
                        .strip(),
                    },
                )

        run_identity_scenario(scenario, timeout=200)
