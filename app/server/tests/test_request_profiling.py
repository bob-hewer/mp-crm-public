"""Opt-in summaries isolate concurrent requests and never disclose SQL/URL inputs."""

import asyncio
import json
import logging
import os
import subprocess
import sys
from typing import cast
from uuid import uuid4

import httpx
import pytest
from fastapi import FastAPI
from sqlalchemy import text

from mp_crm.api.auth_headers import AuthHeadersMiddleware
from mp_crm.core.config import Settings
from mp_crm.core.execution.profiling import (
    current_profile,
    measured,
    profile_section,
    request_profile,
)
from mp_crm.orm.database import Database
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork


def assert_summaries(
    summaries: list[dict[str, object]], responses: list[httpx.Response]
) -> None:
    assert len(summaries) == len(responses)
    assert {row["correlationId"] for row in summaries} == {
        response.headers["X-Request-ID"] for response in responses
    }
    for summary in summaries:
        assert summary["route"] == "/api/records/{object_key}/{record_id}"
        assert summary["sqlCount"] == 1
        assert summary["sqlIncomplete"] == 0
        assert cast("float", summary["sqlMs"]) > 0
        assert cast("float", summary["acquireMs"]) > 0
        assert cast("float", summary["metadataMs"]) > 0
        assert summary["lockWaitMs"] is None
    assert all(
        "private" not in json.dumps(row) and "SELECT" not in json.dumps(row)
        for row in summaries
    )


def test_structural_signatures_remove_literals_and_sections_are_inclusive() -> None:
    with request_profile() as profile:
        contexts = [object(), object()]
        for context, statement in zip(
            contexts,
            ("SELECT 'first-secret', 12", "SELECT 'second-secret', 98"),
            strict=True,
        ):
            profile.sql_started(context, statement)
            profile.sql_finished(context)
        with profile_section("acl"), profile_section("metadata"):
            assert current_profile() is profile
        summary = profile.summary()
        assert summary["sqlCount"] == len(contexts)
        signatures = cast("list[dict[str, object]]", summary["sqlSignatures"])
        assert len(signatures) == 1
        assert signatures[0]["count"] == len(contexts)
        assert cast("float", summary["aclMs"]) >= cast("float", summary["metadataMs"])
        assert summary["sectionTimings"] == "inclusive"
        assert summary["lockWaitMs"] is None
        assert summary["poolWaitMs"] is None
        assert "secret" not in json.dumps(summary)
    assert current_profile() is None


def test_unresolved_auth_path_and_query_are_redacted(
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.INFO, logger="uvicorn.error.mp_crm_request_profile")
    app = FastAPI()
    app.add_middleware(AuthHeadersMiddleware, request_profiling_enabled=True)

    async def scenario() -> None:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            response = await client.get(
                "/api/password-reset/private-token?secret=private-query"
            )
            assert response.is_client_error

    asyncio.run(scenario())
    assert len(caplog.records) == 1
    summary = cast("dict[str, object]", json.loads(caplog.records[0].message))
    assert summary["route"] == "<unresolved>"
    assert "private" not in json.dumps(summary)
    assert summary["acquireMs"] is None


@pytest.mark.integration
@pytest.mark.parametrize("enabled", [True, False])
def test_concurrent_http_summaries_preserve_correlation_without_inputs(
    caplog: pytest.LogCaptureFixture,
    *,
    enabled: bool,
) -> None:
    url = os.environ.get("MP_CRM_TEST_DATABASE_URL")
    if not url:
        pytest.skip("Requires disposable PostgreSQL")
    caplog.set_level(logging.INFO, logger="uvicorn.error.mp_crm_request_profile")

    async def scenario() -> None:
        assert url is not None
        database = Database(
            Settings.model_validate(
                {"database_url": url, "request_profiling_enabled": enabled}
            )
        )
        uow = SqlAlchemyUnitOfWork(database.session_factory)
        entered: asyncio.Queue[None] = asyncio.Queue()
        release = asyncio.Event()
        app = FastAPI()
        app.add_middleware(AuthHeadersMiddleware, request_profiling_enabled=enabled)

        @measured("metadata")
        async def read() -> None:
            assert (current_profile() is not None) == enabled
            await uow.session.execute(
                text("SELECT :value"), {"value": "private-sql-parameter"}
            )
            entered.put_nowait(None)
            await release.wait()

        @app.get("/api/records/{object_key}/{record_id}")
        async def endpoint(object_key: str, record_id: str) -> dict[str, bool]:
            assert object_key == "Test"
            assert record_id
            await uow.execute(read, read=True)
            return {"ok": True}

        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as client:
                paths = [
                    f"/api/records/Test/{uuid4()}?token=private-url-input"
                    for _ in range(2)
                ]
                tasks = [asyncio.create_task(client.get(path)) for path in paths]
                try:
                    for _ in tasks:
                        await asyncio.wait_for(entered.get(), 2)
                finally:
                    release.set()
                    responses = await asyncio.gather(*tasks)
                assert all(response.is_success for response in responses)
                summaries = [
                    cast("dict[str, object]", json.loads(record.message))
                    for record in caplog.records
                    if record.name == "uvicorn.error.mp_crm_request_profile"
                ]
                if enabled:
                    assert_summaries(summaries, responses)
                else:
                    assert summaries == []
                    # Explicit collection also finds no engine listeners when disabled.
                    with request_profile() as profile:

                        async def execute() -> None:
                            await uow.session.execute(text("SELECT 1"))

                        await uow.execute(execute, read=True)
                        assert profile.summary()["sqlCount"] == 0
        finally:
            await database.close()

    asyncio.run(scenario())


def test_uvicorn_runtime_emits_profiles_with_root_warning() -> None:
    source = """
import asyncio, logging, httpx, uvicorn
from fastapi import FastAPI
from mp_crm.api.auth_headers import AuthHeadersMiddleware
logging.getLogger().setLevel(logging.WARNING)
uvicorn.Config('unused:app', log_level='info')
app = FastAPI()
app.add_middleware(AuthHeadersMiddleware, request_profiling_enabled=True)
async def run():
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url='http://test'
    ) as client:
        await client.get('/api/auth/private-token?secret=private-query')
asyncio.run(run())
"""
    process = subprocess.run(  # noqa: S603 - fixed interpreter and test-owned source.
        [sys.executable, "-c", source],
        capture_output=True,
        text=True,
        check=True,
        timeout=10,
    )
    assert '"type": "request.profile"' in process.stderr
    assert '"route": "<unresolved>"' in process.stderr
    assert "private" not in process.stderr
