"""Private, path-style S3 storage tested at the HTTP boundary."""

import asyncio
import hashlib
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import aclosing, asynccontextmanager
from http import HTTPStatus
from pathlib import Path

import pytest
from aiohttp import web
from aiohttp.test_utils import TestServer

from mp_crm.bootstrap.collaboration_provider import blob_storage
from mp_crm.core.config import Settings
from mp_crm.files.i_storage import IBlobStorage, StorageError


@asynccontextmanager
async def storage_test_server(
    handler: Callable[[web.Request], Awaitable[web.StreamResponse]],
    *,
    session_token: str = "",
    prefix: str = "/storage/prefix",
) -> AsyncGenerator[tuple[IBlobStorage, str]]:
    app = web.Application()
    app.router.add_route("*", "/{target:.*}", handler)
    async with TestServer(app) as service:
        endpoint = str(service.make_url("/")).rstrip("/") + prefix
        settings = Settings.model_validate(
            {
                "s3_endpoint": endpoint,
                "s3_bucket": "bucket.example",
                "s3_region": "us-east-1",
                "s3_access_key": "test-access",
                "s3_secret_key": "test-secret",
                "s3_session_token": session_token,
            }
        )
        async with aclosing(blob_storage(settings)) as provider:
            yield await anext(provider), endpoint


@pytest.mark.parametrize(
    ("session_token", "prefix"),
    [("", "/storage/prefix"), ("test-session-token", "/storage//prefix%2Fname%20")],
)
def test_s3_signed_requests_preserve_path_id_and_redact_status(
    session_token: str,
    prefix: str,
) -> None:
    requests: list[web.Request] = []

    async def respond(request: web.Request) -> web.Response:
        requests.append(request)
        if request.method == "PUT":
            assert await request.read() == b"payload"
        return web.Response(body=b"stored" if request.method == "GET" else b"")

    async def scenario() -> None:
        async with storage_test_server(
            respond, session_token=session_token, prefix=prefix
        ) as (
            storage,
            endpoint,
        ):
            previous_backend = (
                "s3:"
                + hashlib.sha256(f"{endpoint}/bucket.example".encode()).hexdigest()[:24]
            )
            assert storage.backend == previous_backend
            await storage.put("ab/abcdef", b"payload")
            assert await storage.get(previous_backend, "ab/abcdef") == b"stored"
            assert await storage.probe() is True
            await storage.delete(previous_backend, "ab/abcdef")
            with pytest.raises(StorageError):
                await storage.get("s3:some-other-storage", "ab/abcdef")
            status = str(storage.status())
            assert "test-access" not in status
            assert "test-secret" not in status
            assert not session_token or session_token not in status

    asyncio.run(scenario())
    assert [(request.method, request.rel_url.raw_path) for request in requests] == [
        ("PUT", f"{prefix}/bucket.example/ab/abcdef"),
        ("GET", f"{prefix}/bucket.example/ab/abcdef"),
        ("HEAD", f"{prefix}/bucket.example"),
        ("DELETE", f"{prefix}/bucket.example/ab/abcdef"),
    ]
    for request in requests:
        assert request.headers["authorization"].startswith("AWS4-HMAC-SHA256 ")
        assert "/us-east-1/s3/aws4_request" in request.headers["authorization"]
        assert "x-amz-content-sha256" in request.headers
        assert request.headers.get("x-amz-security-token") == (session_token or None)
        assert not any(name.lower().startswith("x-amz-acl") for name in request.headers)


@pytest.mark.parametrize("region", ["us-east-1", "invalid region"])
def test_local_files_survive_s3_configuration_and_reject_path_traversal(
    tmp_path: Path,
    region: str,
) -> None:
    local = Settings(file_storage_root=tmp_path)
    external = Settings.model_validate(
        {
            "file_storage_root": tmp_path,
            "s3_endpoint": "https://storage.example.com",
            "s3_bucket": "bucket",
            "s3_region": region,
            "s3_access_key": "test-access",
            "s3_secret_key": "test-secret",
        }
    )

    async def scenario() -> None:
        async with (
            aclosing(blob_storage(local)) as local_provider,
            aclosing(blob_storage(external)) as external_provider,
        ):
            storage = await anext(local_provider)
            s3_storage = await anext(external_provider)
            await storage.put("ab/abcdef", b"local")
            assert await s3_storage.get("local", "ab/abcdef") == b"local"
            if region == "invalid region":
                assert await s3_storage.probe() is False
                with pytest.raises(StorageError):
                    await s3_storage.get(s3_storage.backend, "ab/abcdef")
            with pytest.raises(StorageError):
                await storage.get("local", "../../outside")
            with pytest.raises(StorageError):
                await storage.put("ab/abcdef", b"overwrite")
            assert await storage.get("local", "ab/abcdef") == b"local"
            await s3_storage.delete("local", "ab/abcdef")
            with pytest.raises(StorageError):
                await storage.get("local", "ab/abcdef")

    asyncio.run(scenario())


@pytest.mark.parametrize(
    ("status", "headers", "body"),
    [
        (
            HTTPStatus.TEMPORARY_REDIRECT,
            {"Location": "/unexpected", "x-amz-bucket-region": "us-west-2"},
            b"",
        ),
        (
            HTTPStatus.BAD_REQUEST,
            {"x-amz-bucket-region": "us-west-2"},
            (
                b"<Error><Code>AuthorizationHeaderMalformed</Code>"
                b"<Region>us-west-2</Region><Message>provider-private</Message></Error>"
            ),
        ),
        (
            HTTPStatus.SERVICE_UNAVAILABLE,
            {},
            b"<Error><Code>SlowDown</Code><Message>provider-private</Message></Error>",
        ),
    ],
)
def test_s3_failure_keeps_configured_endpoint_and_safe_error(
    status: HTTPStatus, headers: dict[str, str], body: bytes
) -> None:
    requests: list[str] = []

    async def respond(request: web.Request) -> web.Response:
        requests.append(request.rel_url.raw_path)
        return web.Response(status=status, headers=headers, body=body)

    async def scenario() -> None:
        async with storage_test_server(respond) as (storage, _):
            with pytest.raises(StorageError) as failure:
                await storage.get(storage.backend, "ab/abcdef")
            assert not str(failure.value)
            assert await storage.probe() is False

    asyncio.run(scenario())
    assert requests == [
        "/storage/prefix/bucket.example/ab/abcdef",
        "/storage/prefix/bucket.example",
    ]


def test_provider_reuses_pool_and_closes_after_failure() -> None:
    async def scenario() -> None:
        observed: list[asyncio.Transport] = []

        async def respond(request: web.Request) -> web.Response:
            transport = request.transport
            assert transport is not None
            observed.append(transport)
            return web.Response(status=HTTPStatus.SERVICE_UNAVAILABLE)

        app = web.Application()
        app.router.add_route("HEAD", "/bucket", respond)
        async with TestServer(app) as service:
            settings = Settings.model_validate(
                {
                    "s3_endpoint": str(service.make_url("")).rstrip("/"),
                    "s3_bucket": "bucket",
                    "s3_access_key": "test-access",
                    "s3_secret_key": "test-secret",
                }
            )
            async with aclosing(blob_storage(settings)) as provider:
                storage = await anext(provider)
                assert [await storage.probe() for _ in range(3)] == [False] * 3
                transport = observed[0]
                assert all(connection is transport for connection in observed)
                assert (
                    await asyncio.gather(*(storage.probe() for _ in range(10)))
                    == [False] * 10
                )
            async with asyncio.timeout(5):
                while not all(  # noqa: ASYNC110 - Observe the remote socket closing.
                    connection.is_closing() for connection in observed
                ):
                    await asyncio.sleep(0.01)

    asyncio.run(scenario())


def test_s3_staging_rejects_mismatched_metadata_without_sending() -> None:
    requests: list[str] = []

    async def respond(request: web.Request) -> web.Response:
        requests.append(request.rel_url.raw_path)
        return web.Response()

    async def chunks() -> AsyncGenerator[bytes]:
        yield b"abc"

    async def scenario() -> None:
        async with storage_test_server(respond) as (storage, _):
            for size, checksum in (
                (3, hashlib.sha256(b"wrong").hexdigest()),
                (2, hashlib.sha256(b"abc").hexdigest()),
                (4, hashlib.sha256(b"abc").hexdigest()),
                (52_428_801, hashlib.sha256(b"abc").hexdigest()),
            ):
                async with aclosing(chunks()) as source:
                    with pytest.raises(StorageError):
                        await storage.put_stream("ab/abcdef", source, size, checksum)

    asyncio.run(scenario())
    assert not requests
