"""Separate process startup uses only the publisher's narrow private operation."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from http import HTTPStatus
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
from dishka import AsyncContainer

from mp_crm.api.publication_proxy import STARTUP_PATH
from mp_crm.bootstrap.application import create_app
from mp_crm.bootstrap.metadata_startup import load_startup_metadata, startup_token
from mp_crm.bootstrap.publisher_cli import create_publisher_app
from mp_crm.core.config import Settings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.errors import ConfigurationUnavailableError


def test_concurrent_initialization_and_invalid_credential(tmp_path: Path) -> None:
    def initialize(_: int) -> str:
        return startup_token(tmp_path, initialize=True)

    with ThreadPoolExecutor(max_workers=4) as executor:
        values = set(executor.map(initialize, range(16)))
    assert values == {startup_token(tmp_path)}
    (tmp_path / ".startup-token").write_bytes(b"invalid")
    with pytest.raises(ConfigurationUnavailableError):
        startup_token(tmp_path, initialize=True)


def test_authenticated_private_startup_and_public_route_isolation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    owner = Settings.model_validate({"configuration_source_root": tmp_path})
    runtime = owner.model_copy(update={"publisher_url": "http://publisher"})
    publisher = create_publisher_app(owner)
    public = create_app(runtime)
    load = AsyncMock()
    monkeypatch.setattr("mp_crm.bootstrap.publisher_cli.load_startup_metadata", load)
    client = httpx.AsyncClient

    async def verify() -> None:
        async with client(
            transport=httpx.ASGITransport(app=publisher), base_url="http://publisher"
        ) as api:
            denied = await api.post(STARTUP_PATH)
            assert denied.status_code == HTTPStatus.FORBIDDEN
        async with client(
            transport=httpx.ASGITransport(app=public), base_url="http://server"
        ) as api:
            denied = await api.post(
                STARTUP_PATH, headers={"X-MP-Startup-Token": startup_token(tmp_path)}
            )
            assert denied.status_code == HTTPStatus.NOT_FOUND
        load.assert_not_awaited()

        def transport(**kwargs: object) -> httpx.AsyncClient:
            assert kwargs["trust_env"] is False
            assert kwargs["follow_redirects"] is False
            return client(transport=httpx.ASGITransport(app=publisher))

        monkeypatch.setattr(
            "mp_crm.bootstrap.metadata_startup.httpx.AsyncClient", transport
        )
        await load_startup_metadata(runtime, Mock(spec=AsyncContainer))
        load.assert_awaited_once()

    asyncio.run(verify())


def test_standalone_worker_with_sources_uses_local_application_boundary(
    tmp_path: Path,
) -> None:
    settings = Settings.model_validate({"configuration_source_root": tmp_path})
    administration = AsyncMock(spec=ConfigurationAdministration)
    container = Mock(spec=AsyncContainer)
    container.get = AsyncMock(return_value=administration)
    asyncio.run(load_startup_metadata(settings, container))
    container.get.assert_awaited_once_with(ConfigurationAdministration)
    administration.load_on_start.assert_awaited_once_with()
