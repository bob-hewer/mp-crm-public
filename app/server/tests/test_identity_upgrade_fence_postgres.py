"""Identity schema commands respect the live-operation read fence."""

from __future__ import annotations

import asyncio
from time import monotonic
from typing import TYPE_CHECKING, Literal

import pytest
from sqlalchemy import text

from mp_crm.bootstrap.identity_cli import build_parser, run_schema_command
from mp_crm.core.access.errors import AccessSchemaError
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.errors import IdentitySchemaError
from mp_crm.core.identity.i_credential_repository import ICredentialRepository
from mp_crm.orm.access.tables import ACCESS_SCHEMA_REVISION
from mp_crm.orm.auth.tables import AUTH_REVISION
from mp_crm.orm.calculations.locking import CALCULATION_LOCK
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
type SchemaKind = Literal["access", "auth"]


async def cli_apply(harness: IdentityHarness, kind: SchemaKind) -> object:
    command = "access-schema-apply" if kind == "access" else "auth-schema-apply"
    arguments = build_parser().parse_args([command])
    return await run_schema_command(arguments.command, harness.container)


async def wait_for_schema_fence(
    harness: IdentityHarness, task: asyncio.Task[object]
) -> None:
    deadline = monotonic() + 5
    while monotonic() < deadline:
        if task.done():
            await task
            message = (
                "Schema command completed while the application's read fence was held"
            )
            raise AssertionError(message)
        async with harness.database.engine.connect() as connection:
            waiting = await connection.scalar(
                text(
                    "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype='advisory' "
                    "AND NOT granted AND classid=:class_id AND objid=:object_id "
                    "AND objsubid=1 AND database=(SELECT oid FROM pg_database "
                    "WHERE datname=current_database()))"
                ),
                {
                    "class_id": CALCULATION_LOCK >> 32,
                    "object_id": CALCULATION_LOCK & 0xFFFFFFFF,
                },
            )
        if waiting:
            return
        await asyncio.sleep(0.01)
    message = "Schema command did not wait for the calculation fence"
    raise AssertionError(message)


@pytest.mark.parametrize("kind", ["access", "auth"])
def test_schema_command_waits_for_live_read_uow(kind: SchemaKind) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.bootstrap()
        uow = await harness.container.get(IUnitOfWork)
        credentials = await harness.container.get(ICredentialRepository)
        started, release = asyncio.Event(), asyncio.Event()

        async def read() -> None:
            await credentials.lock_administration()
            started.set()
            await release.wait()

        reader = asyncio.create_task(uow.execute(read, read=True))
        await asyncio.wait_for(started.wait(), timeout=5)
        apply = asyncio.create_task(cli_apply(harness, kind))
        try:
            await wait_for_schema_fence(harness, apply)
            assert not apply.done()
        finally:
            release.set()
            await reader
            result = await apply
        revision = ACCESS_SCHEMA_REVISION if kind == "access" else AUTH_REVISION
        assert result == {"changed": False, "revision": revision}

    run_identity_scenario(scenario)


@pytest.mark.parametrize(
    ("kind", "statement", "query"),
    [
        (
            "access",
            "UPDATE mp_access_schema SET schema_revision=7",
            "SELECT schema_revision FROM mp_access_schema",
        ),
        (
            "auth",
            "UPDATE mp_auth_schema SET revision=3",
            "SELECT revision FROM mp_auth_schema",
        ),
    ],
)
def test_schema_command_rejects_unsupported_revision_and_releases_fence(
    kind: SchemaKind, statement: str, query: str
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        async with harness.database.engine.begin() as connection:
            await connection.execute(text(statement))
            revision = await connection.scalar(text(query))
        with pytest.raises(
            (AccessSchemaError, IdentitySchemaError),
            match=r"Unsupported .* schema revision",
        ):
            await cli_apply(harness, kind)

        uow = await harness.container.get(IUnitOfWork)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        credentials = await harness.container.get(ICredentialRepository)

        async def read() -> object:
            await credentials.lock_administration()
            return await raw.session.scalar(text(query))

        assert (
            await asyncio.wait_for(uow.execute(read, read=True), timeout=5) == revision
        )

    run_identity_scenario(scenario)
