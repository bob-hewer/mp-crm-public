"""Private blob adapters; storage calls happen outside record transactions."""

import asyncio
import hashlib
import hmac
from collections.abc import AsyncGenerator, AsyncIterator
from datetime import UTC, datetime
from functools import partial
from pathlib import Path
from urllib.parse import quote, urlsplit

import httpx

from mp_crm.core.config import Settings
from mp_crm.files.i_storage import StorageError
from mp_crm.files.streams import CHUNK_BYTES, file_io


def _signature(key: bytes, value: str) -> bytes:
    return hmac.new(key, value.encode(), hashlib.sha256).digest()


class BlobStorage:
    def __init__(self, settings: Settings, client: httpx.AsyncClient) -> None:
        self._settings = settings
        self._client = client
        location = f"{settings.s3_endpoint}/{settings.s3_bucket}"
        self.backend = (
            "s3:" + hashlib.sha256(location.encode()).hexdigest()[:24]
            if settings.s3_bucket
            else "local"
        )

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
            await self._request("PUT", key, content)

    async def get(self, backend: str, key: str) -> bytes:
        if backend == "local":
            try:
                return await asyncio.to_thread(self._path(key).read_bytes)
            except OSError as error:
                raise StorageError from error
        if backend != self.backend:
            raise StorageError
        return await self._request("GET", key)

    async def delete(self, backend: str, key: str) -> None:
        if backend == "local":
            await asyncio.to_thread(self._path(key).unlink, missing_ok=True)
        elif backend == self.backend:
            await self._request("DELETE", key)
        else:
            raise StorageError

    async def put_stream(
        self, key: str, chunks: AsyncIterator[bytes], size: int, checksum: str
    ) -> None:
        if self.backend != "local":
            url, headers = self._signed("PUT", key, checksum)
            headers["content-length"] = str(size)
            try:
                async with self._client.stream(
                    "PUT", url, content=chunks, headers=headers
                ) as response:
                    response.raise_for_status()
            except httpx.HTTPError as error:
                raise StorageError from error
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
        url, headers = self._signed("GET", key, hashlib.sha256(b"").hexdigest())
        try:
            async with self._client.stream("GET", url, headers=headers) as response:
                response.raise_for_status()
                async for chunk in response.aiter_bytes(CHUNK_BYTES):
                    yield chunk
        except httpx.HTTPError as error:
            raise StorageError from error

    async def probe(self) -> bool:
        if self.backend == "local":
            return False
        try:
            await self._request("HEAD", "")
        except StorageError:
            return False
        return True

    async def _request(self, method: str, key: str, body: bytes = b"") -> bytes:
        url, headers = self._signed(method, key, hashlib.sha256(body).hexdigest())
        try:
            response = await self._client.request(
                method, url, content=body, headers=headers
            )
            response.raise_for_status()
        except httpx.HTTPError as error:
            raise StorageError from error
        return response.content

    def _signed(self, method: str, key: str, digest: str) -> tuple[str, dict[str, str]]:
        settings = self._settings
        access, secret = settings.s3_access_key, settings.s3_secret_key
        if access is None or secret is None:
            raise StorageError
        now = datetime.now(UTC)
        timestamp, day = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
        url = (
            settings.s3_endpoint.rstrip("/") + "/" + quote(settings.s3_bucket, safe="")
        )
        if key:
            url += "/" + quote(key, safe="/")
        parsed = urlsplit(url)
        headers = {
            "host": parsed.netloc,
            "x-amz-content-sha256": digest,
            "x-amz-date": timestamp,
        }
        if (
            settings.s3_session_token is not None
            and settings.s3_session_token.get_secret_value()
        ):
            headers["x-amz-security-token"] = (
                settings.s3_session_token.get_secret_value()
            )
        signed = ";".join(sorted(headers))
        canonical = "\n".join(
            [
                method,
                parsed.path,
                "",
                "".join(f"{name}:{headers[name]}\n" for name in sorted(headers)),
                signed,
                digest,
            ]
        )
        scope = f"{day}/{settings.s3_region}/s3/aws4_request"
        string = "\n".join(
            [
                "AWS4-HMAC-SHA256",
                timestamp,
                scope,
                hashlib.sha256(canonical.encode()).hexdigest(),
            ]
        )
        signing = _signature(("AWS4" + secret.get_secret_value()).encode(), day)
        for part in (settings.s3_region, "s3", "aws4_request"):
            signing = _signature(signing, part)
        signature = _signature(signing, string).hex()
        headers["authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={access.get_secret_value()}/{scope}, "
            f"SignedHeaders={signed}, Signature={signature}"
        )
        return url, headers
