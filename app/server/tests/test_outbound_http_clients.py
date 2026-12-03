import asyncio
from typing import TYPE_CHECKING

import pytest

from mp_crm.workers.http_clients import OutboundHttpClients

if TYPE_CHECKING:
    import httpx


def test_connections_reused_without_persisting_response_cookies() -> None:
    async def scenario() -> None:
        connections = 0
        requests: list[bytes] = []

        async def serve(
            reader: asyncio.StreamReader, writer: asyncio.StreamWriter
        ) -> None:
            nonlocal connections
            connections += 1
            try:
                while True:
                    requests.append(await reader.readuntil(b"\r\n\r\n"))
                    writer.write(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n"
                        b"Set-Cookie: private=one; Path=/\r\n\r\nok"
                    )
                    await writer.drain()
            except asyncio.IncompleteReadError:
                pass
            finally:
                writer.close()
                await writer.wait_closed()

        pools = OutboundHttpClients()
        opened: list[httpx.AsyncClient] = []
        async with await asyncio.start_server(serve, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            origin = f"http://127.0.0.1:{port}"
            try:
                for _ in range(2):
                    async with pools.client(origin) as client:
                        opened.append(client)
                        assert (await client.get(origin)).text == "ok"
                assert connections == 1
                assert len(requests) == 2  # noqa: PLR2004
                assert all(b"cookie:" not in value.lower() for value in requests)
            finally:
                await pools.close()
            assert all(client.is_closed for client in opened)

    asyncio.run(scenario())


def test_bounded_origins_wait_for_release_and_shutdown_closes_evicted_clients() -> None:
    async def scenario() -> None:
        pools = OutboundHttpClients(max_origins=1)
        entered = asyncio.Event()

        async def next_origin() -> None:
            async with pools.client("https://second.test") as second:
                entered.set()
                assert not second.is_closed

        async with pools.client("https://first.test") as first:
            waiting = asyncio.create_task(next_origin())
            await asyncio.sleep(0)
            assert not entered.is_set()
        await waiting
        assert first.is_closed
        async with pools.client("https://second.test") as second:
            pass
        await pools.close()
        assert second.is_closed
        with pytest.raises(RuntimeError, match="closed"):
            async with pools.client("https://third.test"):
                pytest.fail("Closed owner admitted a request")

    asyncio.run(scenario())


def test_cancelled_delivery_releases_pool_for_shutdown() -> None:
    async def scenario() -> None:
        pools = OutboundHttpClients(max_origins=1)
        entered = asyncio.Event()

        async def delivery() -> None:
            async with pools.client("https://example.test"):
                entered.set()
                await asyncio.Event().wait()

        task = asyncio.create_task(delivery())
        await entered.wait()
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        async with asyncio.timeout(1):
            await pools.close()

    asyncio.run(scenario())
