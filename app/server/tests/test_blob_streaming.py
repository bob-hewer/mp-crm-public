"""Near-limit concurrent streams retain chunks, not whole attachment copies."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
import tracemalloc
from contextlib import aclosing
from typing import TYPE_CHECKING

import pytest
from aiohttp import web

from mp_crm.bootstrap.collaboration_provider import blob_storage
from mp_crm.core.config import Settings
from mp_crm.files.i_storage import StorageError
from mp_crm.files.streams import CHUNK_BYTES, blob_spool
from mp_crm.records.errors import ValueValidationError
from tests.test_blob_storage import storage_test_server

if TYPE_CHECKING:
    from collections.abc import AsyncGenerator
    from pathlib import Path

FILE_BYTES = 10 * 1024 * 1024


async def content() -> AsyncGenerator[bytes]:
    for _ in range(FILE_BYTES // CHUNK_BYTES):
        yield b"x" * CHUNK_BYTES


@pytest.mark.parametrize("concurrency", [1, 5, 10])
def test_concurrent_near_limit_files_have_bounded_memory(
    tmp_path: Path, concurrency: int
) -> None:
    async def scenario() -> None:
        async with aclosing(
            blob_storage(Settings(file_storage_root=tmp_path))
        ) as provider:
            storage = await anext(provider)
            stop = asyncio.Event()
            gaps: list[float] = []

            async def heartbeat() -> None:
                previous = time.perf_counter()
                while not stop.is_set():
                    await asyncio.sleep(0.01)
                    now = time.perf_counter()
                    gaps.append(now - previous)
                    previous = now

            async def transfer(index: int) -> None:
                key = f"ab/{index:032x}"
                async with blob_spool() as source:
                    await source.fill(content(), FILE_BYTES)
                    await storage.put_stream(
                        key, source.chunks(), source.size, source.checksum
                    )
                    async with blob_spool() as downloaded:
                        await downloaded.fill(storage.stream("local", key), FILE_BYTES)
                        assert downloaded.size == FILE_BYTES
                        assert downloaded.checksum == source.checksum
                await storage.delete("local", key)

            pulse = asyncio.create_task(heartbeat())
            tracemalloc.start()
            try:
                await asyncio.gather(*(transfer(index) for index in range(concurrency)))
                _, peak = tracemalloc.get_traced_memory()
            finally:
                tracemalloc.stop()
                stop.set()
                await pulse
            assert peak < (concurrency + 1) * 2 * 1024 * 1024
            assert gaps
            logging.getLogger(__name__).info(
                "streams=%s peak=%s max_loop_gap=%.4fs", concurrency, peak, max(gaps)
            )

    asyncio.run(scenario())


def test_spool_size_failure_and_cancellation_close_input() -> None:
    async def scenario() -> None:
        closed = asyncio.Event()
        entered = asyncio.Event()

        async def held() -> AsyncGenerator[bytes]:
            try:
                yield b"x" * CHUNK_BYTES
                entered.set()
                await asyncio.Event().wait()
            finally:
                closed.set()

        async with blob_spool() as spool:
            with pytest.raises(ValueValidationError):
                await spool.fill(held(), 1)
        assert closed.is_set()
        closed.clear()
        async with blob_spool() as spool:
            pending = asyncio.create_task(spool.fill(held(), FILE_BYTES))
            await entered.wait()
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
        assert closed.is_set()

    asyncio.run(scenario())


def test_s3_stream_signs_digest_and_bounds_transfer_memory() -> None:
    async def respond(request: web.Request) -> web.StreamResponse:
        if request.method == "HEAD":
            return web.Response()
        if request.method == "PUT":
            assert request.content_length == FILE_BYTES
            digest = hashlib.sha256()
            async for chunk in request.content.iter_chunked(CHUNK_BYTES):
                digest.update(chunk)
            assert request.headers["x-amz-content-sha256"] == digest.hexdigest()
            return web.Response()
        response = web.StreamResponse(headers={"Content-Length": str(FILE_BYTES)})
        await response.prepare(request)
        async for chunk in content():
            await response.write(chunk)
        return response

    async def scenario() -> None:
        async with storage_test_server(respond) as (storage, _), blob_spool() as source:
            # Initialize the SDK transport before measuring the transfer itself.
            assert await storage.probe()
            await source.fill(content(), FILE_BYTES)
            tracemalloc.start()
            try:
                await storage.put_stream(
                    "ab/ab", source.chunks(), source.size, source.checksum
                )
                async with blob_spool() as target:
                    await target.fill(
                        storage.stream(storage.backend, "ab/ab"), FILE_BYTES
                    )
                    assert target.checksum == source.checksum
                _, peak = tracemalloc.get_traced_memory()
            finally:
                tracemalloc.stop()
            assert peak < FILE_BYTES // 2

    asyncio.run(scenario())


@pytest.mark.parametrize("cancel", [False, True])
def test_slow_or_failed_s3_read_closes_response(*, cancel: bool) -> None:
    async def scenario() -> None:
        release = asyncio.Event()
        connections: list[asyncio.Transport] = []

        async def respond(request: web.Request) -> web.StreamResponse:
            peer = request.transport
            assert peer is not None
            connections.append(peer)
            response = web.StreamResponse(headers={"Content-Length": str(FILE_BYTES)})
            await response.prepare(request)
            await response.write(b"x" * CHUNK_BYTES)
            await release.wait()
            peer.abort()
            return response

        async with storage_test_server(respond) as (storage, _):
            try:
                async with aclosing(storage.stream(storage.backend, "ab/ab")) as stream:
                    received = 0
                    while received < CHUNK_BYTES:
                        received += len(await anext(stream))
                    task = asyncio.create_task(_next_chunk(stream))
                    await asyncio.sleep(0)
                    assert not task.done()
                    if cancel:
                        task.cancel()
                    else:
                        release.set()
                    with pytest.raises(
                        asyncio.CancelledError if cancel else StorageError
                    ):
                        await task
                async with asyncio.timeout(5):
                    while not connections[0].is_closing():  # noqa: ASYNC110 - Observe the remote socket closing.
                        await asyncio.sleep(0.01)
            finally:
                release.set()

    asyncio.run(scenario())


async def _next_chunk(stream: AsyncGenerator[bytes]) -> bytes:
    return await anext(stream)
