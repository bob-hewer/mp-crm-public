"""Application-owned bounded HTTP pools, isolated by original TLS origin."""

import asyncio
from collections import OrderedDict
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from http.cookiejar import Cookie, CookieJar, DefaultCookiePolicy
from urllib.request import Request

import httpx


class _NoCookies(DefaultCookiePolicy):
    def set_ok(self, cookie: Cookie, request: Request) -> bool:
        _ = cookie, request
        return False


@dataclass(slots=True)
class _Client:
    value: httpx.AsyncClient
    active: int = 0


class OutboundHttpClients:
    def __init__(self, *, max_origins: int = 32) -> None:
        if max_origins < 1:
            message = "HTTP pool origin bound must be positive"
            raise ValueError(message)
        self._maximum = max_origins
        self._clients: OrderedDict[str, _Client] = OrderedDict()
        self._condition = asyncio.Condition()
        self._closing = False

    @asynccontextmanager
    async def client(self, origin: str) -> AsyncGenerator[httpx.AsyncClient]:
        async with self._condition:
            while True:
                if self._closing:
                    message = "Outbound HTTP pools are closed"
                    raise RuntimeError(message)
                entry = self._clients.get(origin)
                if entry is not None:
                    self._clients.move_to_end(origin)
                    break
                if len(self._clients) < self._maximum:
                    entry = _Client(
                        httpx.AsyncClient(
                            timeout=10,
                            follow_redirects=False,
                            trust_env=False,
                            cookies=CookieJar(policy=_NoCookies()),
                            limits=httpx.Limits(
                                max_connections=4, max_keepalive_connections=4
                            ),
                        )
                    )
                    self._clients[origin] = entry
                    break
                idle = next(
                    (key for key, value in self._clients.items() if not value.active),
                    None,
                )
                if idle is not None:
                    await _close(self._clients.pop(idle).value)
                    continue
                await self._condition.wait()
            entry.active += 1
        try:
            yield entry.value
        finally:
            async with self._condition:
                entry.active -= 1
                self._condition.notify_all()

    async def close(self) -> None:
        async with self._condition:
            self._closing = True
            self._condition.notify_all()
            await self._condition.wait_for(
                lambda: all(not entry.active for entry in self._clients.values())
            )
            clients = tuple(self._clients.values())
            self._clients.clear()
        await asyncio.gather(*(_close(entry.value) for entry in clients))


async def _close(client: httpx.AsyncClient) -> None:
    close = asyncio.create_task(client.aclose())
    try:
        await asyncio.shield(close)
    finally:
        await close
