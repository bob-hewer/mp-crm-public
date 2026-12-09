"""Application bootstrap and liveness tests."""

import asyncio
from collections.abc import Callable
from contextlib import nullcontext
from unittest.mock import AsyncMock, Mock
from uuid import UUID

import pytest
from fastapi import status
from fastapi.testclient import TestClient
from sqlalchemy.exc import OperationalError

from mp_crm.bootstrap import create_app
from mp_crm.bootstrap.cli import main
from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.publisher_cli import main as publisher_main
from mp_crm.core.config import Settings
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm import SqlAlchemyUnitOfWork
from mp_crm.orm.execution.unit_of_work import ExecutionUnitOfWork


def test_liveness_and_container_shutdown(monkeypatch: pytest.MonkeyPatch) -> None:
    def prepared(
        _: object,
        *,
        on_runtime_lost: Callable[[], None] | None = None,
        deployment: UUID | None = None,
    ) -> nullcontext[None]:
        assert on_runtime_lost is None
        assert deployment is None
        return nullcontext()

    monkeypatch.setattr("mp_crm.bootstrap.application.prepared_caches", prepared)
    monkeypatch.setattr("mp_crm.bootstrap.application.listen_changes", AsyncMock())
    app = create_app(Settings.model_validate({}))

    with TestClient(app) as client:
        response = client.get("/api/health/live")
        assert response.status_code == status.HTTP_200_OK
        assert response.json() == {"status": "ok", "service": "mp-crm-python"}
        assert app.state.dishka_container_closed is False

    assert app.state.dishka_container_closed is True


def test_unavailable_database_refuses_startup_and_closes_container() -> None:
    settings = Settings.model_validate(
        {
            "database_url": "postgresql+psycopg://u:test_only@127.0.0.1:1/mp_crm?connect_timeout=1",
            "database_probe_timeout_seconds": 0.1,
        },
    )
    app = create_app(settings)

    async def startup() -> None:
        with pytest.raises(OperationalError):
            async with app.router.lifespan_context(app):
                pytest.fail("A 1.5 runtime must verify deployment before startup")

    asyncio.run(startup())
    assert app.state.dishka_container_closed is True


@pytest.mark.parametrize(
    "database_url",
    [
        " postgresql+psycopg://u:S3CR3T@h/d",
        "postgresql+psycopg://u:S3CR3T@h/d ",
        "POSTGRESQL+PSYCOPG://u:S3CR3T@h/d",
        "postgresql://u:S3CR3T@h/d",
        "postgresql+psycopg://u:S3CR3T@h:not-a-port/d",
        "postgresql+psycopg://u:S3CR3T@h:65536/d",
    ],
)
def test_cli_rejects_invalid_database_url_without_starting_server(
    database_url: str,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    run_server = Mock()
    monkeypatch.setenv("MP_CRM_DATABASE_URL", database_url)
    monkeypatch.setattr("mp_crm.bootstrap.cli.uvicorn.Server", run_server)

    with pytest.raises(SystemExit) as caught:
        main([])

    captured = capsys.readouterr()
    assert caught.value.code != 0
    assert not run_server.called
    assert "database_url" in captured.err
    assert "S3CR3T" not in captured.out + captured.err
    assert database_url not in captured.out + captured.err


@pytest.mark.parametrize("role", ["api", "publisher"])
def test_cli_owner_loss_requests_server_shutdown(
    monkeypatch: pytest.MonkeyPatch,
    role: str,
) -> None:
    server = Mock(should_exit=False)

    def application(
        _: Settings, *, on_runtime_lost: Callable[[], None], apply_metadata: bool = True
    ) -> Mock:
        assert apply_metadata
        server.run.side_effect = on_runtime_lost
        return Mock()

    factory = (
        "mp_crm.bootstrap.cli.create_app"
        if role == "api"
        else "mp_crm.bootstrap.publisher_cli.create_publisher_app"
    )
    monkeypatch.setattr(factory, application)
    configuration = Mock()
    configure = Mock(return_value=configuration)
    monkeypatch.setattr("mp_crm.bootstrap.cli.uvicorn.Config", configure)
    monkeypatch.setattr(
        "mp_crm.bootstrap.cli.uvicorn.Server", Mock(return_value=server)
    )
    (main if role == "api" else publisher_main)([])
    server.run.assert_called_once()
    assert server.should_exit is True
    assert configure.call_args.kwargs["proxy_headers"] is False


def test_dishka_resolves_sqlalchemy_unit_of_work(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    async def resolve() -> None:
        container = create_container(Settings.model_validate({}))
        try:
            unit_of_work = await container.get(IUnitOfWork)
            concrete = await container.get(SqlAlchemyUnitOfWork)
            assert isinstance(unit_of_work, ExecutionUnitOfWork)
            assert isinstance(concrete, SqlAlchemyUnitOfWork)
            assert unit_of_work is not concrete

            # The facade must call the SAME concrete coordinator resolved by DI.
            # Do not connect to PostgreSQL in this wiring-only test.
            expected_result = object()
            execute = AsyncMock(return_value=expected_result)
            monkeypatch.setattr(concrete, "execute", execute)

            async def operation() -> object:
                return expected_result

            assert await unit_of_work.execute(operation) is expected_result
            execute.assert_awaited_once()
            assert execute.await_args is not None
            delegated_operation = execute.await_args.args[0]
            assert callable(delegated_operation)
        finally:
            await container.close()

    asyncio.run(resolve())
