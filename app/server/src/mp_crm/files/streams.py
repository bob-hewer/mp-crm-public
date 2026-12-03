"""Bounded disk spooling with cancellation-safe ownership of file handles."""

import asyncio
import hashlib
import tempfile
from collections.abc import AsyncGenerator, Callable
from contextlib import aclosing, asynccontextmanager

from mp_crm.records.errors import fail_value

CHUNK_BYTES = 262_144


async def file_io[T](operation: Callable[[], T]) -> T:
    task = asyncio.create_task(asyncio.to_thread(operation))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # A thread cannot be cancelled. Join before releasing/closing its handle.
        await task
        raise


class BlobSpool:
    def __init__(self, stream: tempfile.SpooledTemporaryFile[bytes]) -> None:
        self._stream = stream
        self.size = 0
        self.checksum = ""

    async def fill(self, chunks: AsyncGenerator[bytes], maximum: int) -> None:
        async with aclosing(chunks):
            await self._fill(chunks, maximum)

    async def _fill(self, chunks: AsyncGenerator[bytes], maximum: int) -> None:
        digest = hashlib.sha256()
        async for chunk in chunks:
            self.size += len(chunk)
            if self.size > maximum:
                fail_value("File exceeds the upload size limit")

            # ASGI/storage peers can supply a larger chunk; never make a copy
            # of the whole body and keep hashing off the event loop.
            def write(data: bytes = chunk) -> None:
                self._stream.write(data)
                digest.update(data)

            await file_io(write)
        self.checksum = digest.hexdigest()
        await file_io(lambda: self._stream.seek(0))

    async def chunks(self) -> AsyncGenerator[bytes]:
        while chunk := await file_io(lambda: self._stream.read(CHUNK_BYTES)):
            yield chunk


@asynccontextmanager
async def blob_spool() -> AsyncGenerator[BlobSpool]:
    # Opening synchronously keeps ownership established even if cancellation
    # arrives immediately; all bulk reads/writes and close run off-loop.
    with tempfile.SpooledTemporaryFile(max_size=1, mode="w+b") as stream:
        stream.rollover()
        try:
            yield BlobSpool(stream)
        finally:
            await file_io(stream.close)
