"""External S3 transport is private, path-style, signed, and fails closed."""

import asyncio
from pathlib import Path

import httpx
import pytest

from mp_crm.bootstrap.collaboration_provider import blob_storage
from mp_crm.core.config import Settings
from mp_crm.files.i_storage import StorageError
from mp_crm.files.storage import BlobStorage


def test_s3_signed_requests_empty_session_token_and_redacted_status(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    requests: list[httpx.Request] = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, content=b"stored")

    original_client = httpx.AsyncClient

    def create_client(*, timeout: int, follow_redirects: bool) -> httpx.AsyncClient:
        assert follow_redirects is False
        return original_client(
            timeout=timeout,
            follow_redirects=follow_redirects,
            transport=httpx.MockTransport(respond),
        )

    monkeypatch.setattr(httpx, "AsyncClient", create_client)
    client = create_client(timeout=30, follow_redirects=False)
    storage = BlobStorage(
        Settings.model_validate(
            {
                "s3_endpoint": "https://storage.example.com/prefix",
                "s3_bucket": "bucket",
                "s3_region": "us-east-1",
                "s3_access_key": "test-access",
                "s3_secret_key": "test-secret",
                "s3_session_token": "",
            }
        ),
        client,
    )

    async def scenario() -> None:
        await storage.put("ab/abcdef", b"payload")
        assert await storage.get(storage.backend, "ab/abcdef") == b"stored"
        assert await storage.probe() is True
        await storage.delete(storage.backend, "ab/abcdef")
        with pytest.raises(StorageError):
            await storage.get("s3:some-other-storage", "ab/abcdef")

    async def managed() -> None:
        try:
            await scenario()
            assert not client.is_closed
        finally:
            await client.aclose()

    asyncio.run(managed())
    assert client.is_closed
    assert [request.method for request in requests] == ["PUT", "GET", "HEAD", "DELETE"]
    assert str(requests[0].url) == "https://storage.example.com/prefix/bucket/ab/abcdef"
    assert requests[0].content == b"payload"
    for request in requests:
        assert "AWS4-HMAC-SHA256" in request.headers["authorization"]
        assert "/us-east-1/s3/aws4_request" in request.headers["authorization"]
        assert "x-amz-content-sha256" in request.headers
        assert "x-amz-security-token" not in request.headers
    assert "test-access" not in str(storage.status())
    assert "test-secret" not in str(storage.status())


def test_local_files_survive_s3_configuration_and_reject_path_traversal(
    tmp_path: Path,
) -> None:
    client = httpx.AsyncClient()
    local = BlobStorage(Settings(file_storage_root=tmp_path), client)
    external = BlobStorage(
        Settings.model_validate(
            {
                "file_storage_root": tmp_path,
                "s3_endpoint": "https://storage.example.com",
                "s3_bucket": "bucket",
                "s3_access_key": "test-access",
                "s3_secret_key": "test-secret",
            }
        ),
        client,
    )

    async def scenario() -> None:
        await local.put("ab/abcdef", b"local")
        assert await external.get("local", "ab/abcdef") == b"local"
        with pytest.raises(StorageError):
            await local.get("local", "../../outside")
        with pytest.raises(StorageError):
            await local.put("ab/abcdef", b"overwrite")
        assert await local.get("local", "ab/abcdef") == b"local"
        await external.delete("local", "ab/abcdef")
        with pytest.raises(StorageError):
            await local.get("local", "ab/abcdef")

    async def managed() -> None:
        try:
            await scenario()
        finally:
            await client.aclose()

    asyncio.run(managed())


def test_provider_reuses_pool_and_closes_after_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    clients: list[httpx.AsyncClient] = []
    original = httpx.AsyncClient

    def create_client(*, timeout: int, follow_redirects: bool) -> httpx.AsyncClient:
        client = original(
            timeout=timeout,
            follow_redirects=follow_redirects,
            transport=httpx.MockTransport(lambda _: httpx.Response(503)),
        )
        clients.append(client)
        return client

    monkeypatch.setattr(httpx, "AsyncClient", create_client)
    settings = Settings.model_validate(
        {
            "s3_endpoint": "https://storage.example.com",
            "s3_bucket": "bucket",
            "s3_access_key": "test-access",
            "s3_secret_key": "test-secret",
        }
    )

    async def scenario() -> None:
        provider = blob_storage(settings)
        storage = await anext(provider)
        try:
            assert (
                await asyncio.gather(*(storage.probe() for _ in range(10)))
                == [False] * 10
            )
            assert len(clients) == 1
            assert not clients[0].is_closed
        finally:
            await provider.aclose()
        assert clients[0].is_closed

    asyncio.run(scenario())
