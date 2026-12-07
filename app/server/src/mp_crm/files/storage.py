"""Private blob adapters; storage calls happen outside record transactions."""

import asyncio
import hashlib
import io
import os
import ssl
import tempfile
from collections.abc import AsyncGenerator, AsyncIterator
from contextlib import AsyncExitStack, contextmanager
from functools import partial
from http import HTTPStatus
from pathlib import Path
from typing import TYPE_CHECKING, cast
from urllib.parse import urlsplit, urlunsplit

from aiobotocore.config import AioConfig
from aiobotocore.httpxsession import HttpxSession
from aiobotocore.session import get_session
from botocore.exceptions import BotoCoreError, ClientError
from httpx import URL, InvalidURL

from mp_crm.core.config import Settings
from mp_crm.files.i_storage import StorageError
from mp_crm.files.streams import CHUNK_BYTES, file_io

if TYPE_CHECKING:
    from collections.abc import Generator

    from aiobotocore.session import ClientCreatorContext
    from botocore.awsrequest import AWSRequest, AWSResponse
    from types_aiobotocore_s3.client import S3Client


@contextmanager
def _s3_errors() -> Generator[None]:
    try:
        yield
    except BotoCoreError, ClientError, OSError:
        raise StorageError from None


def _reject_failed_response(
    response: tuple[AWSResponse, object] | None, **_: object
) -> None:
    # The SDK's S3 region redirector can replay a failed request even when
    # ordinary retries are disabled. Keep the configured endpoint and region.
    if response is not None and response[0].status_code >= HTTPStatus.MULTIPLE_CHOICES:
        raise StorageError


def _add_endpoint_path(prefix: str, request: AWSRequest, **_: object) -> None:
    url = request.url
    if not isinstance(url, str):
        raise StorageError
    target = urlsplit(url)
    request.url = urlunsplit(
        (
            target.scheme,
            target.netloc,
            prefix + target.path,
            target.query,
            target.fragment,
        )
    )


async def open_s3_client(settings: Settings, resources: AsyncExitStack) -> S3Client:
    access, secret = settings.s3_access_key, settings.s3_secret_key
    if access is None or secret is None:
        raise StorageError
    token = settings.s3_session_token
    timeout = 30
    connector_args: dict[str, float | ssl.SSLContext] = {
        "write_timeout": timeout,
        "pool_timeout": timeout,
    }
    try:
        # Keep support for custom CA roots configured through the HTTP transport.
        cafile = os.environ.get("SSL_CERT_FILE")
        capath = os.environ.get("SSL_CERT_DIR")
        if cafile or capath:
            connector_args["ssl_context"] = await asyncio.to_thread(
                ssl.create_default_context,
                cafile=cafile or None,
                capath=None if cafile else capath,
            )
        # The endpoint ruleset collapses slashes and re-encodes custom paths.
        # Let the SDK address the origin, then restore the prefix before signing.
        endpoint = URL(settings.s3_endpoint.rstrip("/"))
        prefix = endpoint.raw_path.decode("ascii").rstrip("/")
        config = AioConfig(
            # The SDK's aiohttp transport follows HTTP redirects.
            # The type stub for this SDK release lists only aiohttp.
            http_session_cls=HttpxSession,  # pyright: ignore[reportArgumentType]
            connector_args=connector_args,
            signature_version="s3v4",
            connect_timeout=timeout,
            read_timeout=timeout,
            max_pool_connections=100,
            retries={"mode": "standard", "total_max_attempts": 1},
            s3={"addressing_style": "path", "payload_signing_enabled": True},
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
            use_dualstack_endpoint=False,
            use_fips_endpoint=False,
        )
        client_context = cast(
            "ClientCreatorContext[S3Client]",
            get_session().create_client(
                "s3",
                endpoint_url=str(endpoint.copy_with(raw_path=b"/")),
                region_name=settings.s3_region,
                aws_access_key_id=access.get_secret_value(),
                aws_secret_access_key=secret.get_secret_value(),
                aws_session_token=(token.get_secret_value() or None) if token else None,
                verify=True,
                config=config,
            ),
        )
        client = await resources.enter_async_context(client_context)
    except BotoCoreError, ClientError, InvalidURL, OSError, ValueError:
        raise StorageError from None

    if prefix:
        client.meta.events.register(
            "before-sign.s3", partial(_add_endpoint_path, prefix)
        )
    client.meta.events.register_first("needs-retry.s3", _reject_failed_response)
    return client


class _UploadFile(io.BufferedRandom):
    """Seekable SDK body with bounded, off-loop reads for async HTTP transfers."""

    async def __aiter__(self) -> AsyncGenerator[bytes]:
        while chunk := await file_io(partial(self.read, CHUNK_BYTES)):
            yield chunk


class BlobStorage:
    def __init__(self, settings: Settings, client: S3Client | None = None) -> None:
        self._settings = settings
        self._client = client
        location = f"{settings.s3_endpoint}/{settings.s3_bucket}"
        self.backend = (
            "s3:" + hashlib.sha256(location.encode()).hexdigest()[:24]
            if settings.s3_bucket
            else "local"
        )

    @property
    def _s3(self) -> S3Client:
        if self._client is None:
            raise StorageError
        return self._client

    def status(self) -> dict[str, object]:
        return {
            "configured": bool(self._settings.s3_bucket),
            "backend": "s3" if self._settings.s3_bucket else "local",
            "endpoint": self._settings.s3_endpoint or None,
            "bucket": self._settings.s3_bucket or None,
            "region": self._settings.s3_region if self._settings.s3_bucket else None,
            "maxUploadBytes": self._settings.file_max_bytes,
        }

    def _path(self, key: str) -> Path:
        if not key or any(char not in "0123456789abcdef-/" for char in key):
            raise StorageError
        root = self._settings.file_storage_root.resolve()
        target = (root / key).resolve()
        if not target.is_relative_to(root):
            raise StorageError
        return target

    async def put(self, key: str, content: bytes) -> None:
        if self.backend == "local":

            def write() -> None:
                path = self._path(key)
                path.parent.mkdir(parents=True, exist_ok=True)
                with path.open("xb") as stream:
                    stream.write(content)

            try:
                await asyncio.to_thread(write)
            except OSError as error:
                raise StorageError from error
        else:
            with _s3_errors():
                await self._s3.put_object(
                    Bucket=self._settings.s3_bucket, Key=key, Body=content
                )

    async def get(self, backend: str, key: str) -> bytes:
        if backend == "local":
            try:
                return await asyncio.to_thread(self._path(key).read_bytes)
            except OSError as error:
                raise StorageError from error
        if backend != self.backend:
            raise StorageError
        with _s3_errors():
            response = await self._s3.get_object(
                Bucket=self._settings.s3_bucket, Key=key
            )
            async with response["Body"] as body:
                return await body.read()

    async def delete(self, backend: str, key: str) -> None:
        if backend == "local":
            await asyncio.to_thread(self._path(key).unlink, missing_ok=True)
        elif backend == self.backend:
            with _s3_errors():
                await self._s3.delete_object(Bucket=self._settings.s3_bucket, Key=key)
        else:
            raise StorageError

    async def put_stream(
        self, key: str, chunks: AsyncIterator[bytes], size: int, checksum: str
    ) -> None:
        if self.backend != "local":
            await self._put_s3_stream(key, chunks, size, checksum)
            return
        path = self._path(key)
        try:
            await file_io(lambda: path.parent.mkdir(parents=True, exist_ok=True))
            # Establish handle ownership before an await can be cancelled.
            stream = path.open("xb")
            try:
                async for chunk in chunks:
                    await file_io(partial(stream.write, chunk))
            finally:
                await file_io(stream.close)
        except OSError as error:
            raise StorageError from error

    async def stream(self, backend: str, key: str) -> AsyncGenerator[bytes]:
        if backend == "local":
            try:
                stream = self._path(key).open("rb")
                try:
                    while chunk := await file_io(lambda: stream.read(CHUNK_BYTES)):
                        yield chunk
                finally:
                    await file_io(stream.close)
            except OSError as error:
                raise StorageError from error
            return
        if backend != self.backend:
            raise StorageError
        with _s3_errors():
            response = await self._s3.get_object(
                Bucket=self._settings.s3_bucket, Key=key
            )
            async with response["Body"] as body:
                async for chunk in body.iter_chunks(CHUNK_BYTES):
                    yield chunk

    async def probe(self) -> bool:
        if self.backend == "local":
            return False
        try:
            with _s3_errors():
                await self._s3.head_bucket(Bucket=self._settings.s3_bucket)
        except StorageError:
            return False
        return True

    async def _put_s3_stream(
        self, key: str, chunks: AsyncIterator[bytes], size: int, checksum: str
    ) -> None:
        if not 0 <= size <= self._settings.file_max_bytes:
            raise StorageError
        digest = hashlib.sha256()
        received = 0

        # The SDK signs a seekable binary file. Stage an async iterator on disk
        # and validate its metadata before sending any bytes to the provider.
        with (
            _s3_errors(),
            tempfile.TemporaryFile(buffering=0) as raw,
            _UploadFile(cast("io.RawIOBase", raw)) as body,
        ):
            async for chunk in chunks:
                received += len(chunk)
                if received > size:
                    raise StorageError

                def write(data: bytes = chunk) -> None:
                    body.write(data)
                    digest.update(data)

                await file_io(write)
            if received != size or digest.hexdigest() != checksum:
                raise StorageError
            await file_io(partial(body.seek, 0))
            await self._s3.put_object(
                Bucket=self._settings.s3_bucket,
                Key=key,
                Body=body,
                ContentLength=size,
            )
