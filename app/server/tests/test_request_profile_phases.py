"""Diagnostic phases remain opt-in, process GC overlap is not request causality."""

import asyncio
import gc
import json
import logging
from collections.abc import AsyncIterator
from typing import cast

import httpx
import pytest
from fastapi import FastAPI
from starlette.responses import StreamingResponse

from mp_crm.api.auth_headers import AuthHeadersMiddleware
from mp_crm.core.execution import profiling
from mp_crm.core.execution.profiling import (
    current_profile,
    measured,
    measured_sync,
    request_profile,
)


def test_gc_overlap_counts_all_active_profiles_and_callbacks_are_removed() -> None:
    callbacks = tuple(gc.callbacks)
    with request_profile() as outer:
        with request_profile() as inner:
            before = (outer.gc_overlap_count, inner.gc_overlap_count)
            assert outer.gc_event in gc.callbacks
            assert inner.gc_event in gc.callbacks
            gc.collect(0)
            assert outer.gc_overlap_count > before[0]
            assert inner.gc_overlap_count > before[1]
            assert outer.gc_overlap_ms >= 0
            assert inner.gc_overlap_ms >= 0
            assert inner.summary()["gcTimings"] == (
                "process overlap; not attributed request cause"
            )
        assert inner.gc_event not in gc.callbacks
        assert current_profile() is outer
    assert tuple(gc.callbacks) == callbacks
    assert current_profile() is None


def test_exception_and_cancellation_remove_transient_gc_callbacks() -> None:
    callbacks = tuple(gc.callbacks)

    @measured_sync("metadataProjection")
    def failed_projection() -> None:
        message = "diagnostic fixture"
        raise RuntimeError(message)

    with (
        pytest.raises(RuntimeError, match="diagnostic fixture"),
        request_profile() as p,
    ):
        failed_projection()
    assert p.sync_counts["metadataProjection"] == 1
    assert p.sync_cpu["metadataProjection"] >= 0
    assert tuple(gc.callbacks) == callbacks
    assert current_profile() is None

    async def scenario() -> None:
        entered = asyncio.Event()

        async def waiting() -> None:
            with request_profile():
                entered.set()
                await asyncio.Event().wait()

        task = asyncio.create_task(waiting())
        await entered.wait()
        assert len(gc.callbacks) == len(callbacks) + 1
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert tuple(gc.callbacks) == callbacks

    asyncio.run(scenario())


def test_disabled_sync_phase_does_not_read_cpu_clock(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def unavailable_clock() -> float:
        raise AssertionError

    monkeypatch.setattr(profiling, "thread_time", unavailable_clock)

    @measured_sync("metadataProjection")
    def project(value: str) -> dict[str, str]:
        return {"label": value}

    callbacks = tuple(gc.callbacks)
    assert current_profile() is None
    assert project("safe") == {"label": "safe"}
    assert tuple(gc.callbacks) == callbacks


@pytest.mark.parametrize("enabled", [True, False])
def test_preheaders_and_sync_projection_are_distinct_from_body_wait(
    caplog: pytest.LogCaptureFixture, *, enabled: bool
) -> None:
    callbacks = tuple(gc.callbacks)
    logger = "uvicorn.error.mp_crm_request_profile"
    caplog.set_level(logging.INFO, logger=logger)
    app = FastAPI()
    app.add_middleware(AuthHeadersMiddleware, request_profiling_enabled=enabled)

    @measured_sync("metadataProjection")
    def project() -> dict[str, bool]:
        assert (current_profile() is not None) == enabled
        assert len(gc.callbacks) == len(callbacks) + int(enabled)
        return {"ok": True}

    @measured("catalogue")
    async def catalogue() -> dict[str, bool]:
        await asyncio.sleep(0)
        return project()

    @measured("translations")
    async def translations() -> dict[str, bool]:
        return await catalogue()

    @app.get("/api/ui/translations/{locale}")
    async def endpoint(locale: str) -> StreamingResponse:
        assert locale == "ru"
        value = await translations()

        async def body() -> AsyncIterator[bytes]:
            await asyncio.sleep(0.01)
            yield json.dumps(value).encode()

        return StreamingResponse(body(), media_type="application/json")

    async def scenario() -> None:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            response = await client.get("/api/ui/translations/ru?private=secret")
            assert response.json() == {"ok": True}

    asyncio.run(scenario())
    assert tuple(gc.callbacks) == callbacks
    summaries = [
        cast("dict[str, object]", json.loads(record.getMessage()))
        for record in caplog.records
        if record.name == logger
    ]
    if not enabled:
        assert summaries == []
        return
    assert len(summaries) == 1
    summary = summaries[0]
    assert summary["route"] == "/api/ui/translations/{locale}"
    assert summary["metadataProjectionCount"] == 1
    assert cast("float", summary["metadataProjectionThreadCpuMs"]) >= 0
    assert (
        cast("float", summary["translationsMs"])
        >= cast("float", summary["catalogueMs"])
        >= cast("float", summary["metadataProjectionMs"])
    )
    assert cast("float", summary["wallMs"]) > cast("float", summary["preheadersMs"]) + 5
    assert summary["sectionTimings"] == "inclusive"
    assert summary["lockWaitMs"] is None
    assert summary["poolWaitMs"] is None
    assert "secret" not in json.dumps(summary)
