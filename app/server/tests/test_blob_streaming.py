"""Near-limit concurrent streams retain chunks, not whole attachment copies."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import time
import tracemalloc
from typing import TYPE_CHECKING

import httpx
import pytest

from mp_crm.core.config import Settings
from mp_crm.files.i_storage import StorageError
from mp_crm.files.storage import BlobStorage
from mp_crm.files.streams import CHUNK_BYTES, blob_spool
from mp_crm.records.errors import ValueValidationError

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
        async with httpx.AsyncClient() as client:
            storage = BlobStorage(Settings(file_storage_root=tmp_path), client)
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


def test_s3_stream_signs_digest_and_does_not_buffer_download() -> None:
    class Chunks(httpx.AsyncByteStream):
        async def __aiter__(self) -> AsyncGenerator[bytes]:
            async for chunk in content():
                yield chunk

    async def scenario() -> None:
        async def respond(request: httpx.Request) -> httpx.Response:
            if request.method == "PUT":
                assert request.headers["content-length"] == str(FILE_BYTES)
                digest = hashlib.sha256()
                assert isinstance(request.stream, httpx.AsyncByteStream)
                async for chunk in request.stream:
                    digest.update(chunk)
                assert request.headers["x-amz-content-sha256"] == digest.hexdigest()
                return httpx.Response(200)
            return httpx.Response(200, stream=Chunks())

        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            storage = BlobStorage(
                Settings.model_validate(
                    {
                        "s3_endpoint": "https://storage.test",
                        "s3_bucket": "test",
                        "s3_access_key": "test",
                        "s3_secret_key": "test",
                    }
                ),
                client,
            )
            async with blob_spool() as source:
                await source.fill(content(), FILE_BYTES)
                await storage.put_stream(
                    "ab/ab", source.chunks(), source.size, source.checksum
                )
                async with blob_spool() as target:
                    await target.fill(
                        storage.stream(storage.backend, "ab/ab"), FILE_BYTES
                    )
                    assert target.checksum == source.checksum

    asyncio.run(scenario())


@pytest.mark.parametrize("cancel", [False, True])
def test_slow_or_failed_s3_read_closes_response(*, cancel: bool) -> None:
    async def scenario() -> None:
        entered, closed = asyncio.Event(), asyncio.Event()

        class Held(httpx.AsyncByteStream):
            async def __aiter__(self) -> AsyncGenerator[bytes]:
                yield b"x" * CHUNK_BYTES
                entered.set()
                if cancel:
                    await asyncio.Event().wait()
                message = "storage interrupted"
                raise httpx.ReadError(message)

            async def aclose(self) -> None:
                closed.set()

        async with httpx.AsyncClient(
            transport=httpx.MockTransport(lambda _: httpx.Response(200, stream=Held()))
        ) as client:
            storage = BlobStorage(
                Settings.model_validate(
                    {
                        "s3_endpoint": "https://storage.test",
                        "s3_bucket": "test",
                        "s3_access_key": "test",
                        "s3_secret_key": "test",
                    }
                ),
                client,
            )
            async with blob_spool() as spool:
                task = asyncio.create_task(
                    spool.fill(storage.stream(storage.backend, "ab/ab"), FILE_BYTES)
                )
                await entered.wait()
                if cancel:
                    task.cancel()
                with pytest.raises(asyncio.CancelledError if cancel else StorageError):
                    await task
            assert closed.is_set()

    asyncio.run(scenario())
