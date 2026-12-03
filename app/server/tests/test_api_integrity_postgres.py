"""PostgreSQL/HTTP acceptance of replay, conflicts, queries and auth rollback."""

from __future__ import annotations

import asyncio
from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest
from fastapi import Request
from sqlalchemy import (
    Column,
    Integer,
    MetaData,
    Table,
    UniqueConstraint,
    func,
    select,
)
from sqlalchemy.exc import IntegrityError, SQLAlchemyError

from mp_crm.api.error_handlers import expected_error
from mp_crm.orm.auth.session_repository import SessionRepository
from mp_crm.orm.auth.tables import authentication_tables
from mp_crm.orm.configuration.repository import ConfigurationRepository
from mp_crm.orm.execution.command_replay_repository import CommandReplayRepository
from mp_crm.orm.execution.tables import command_replays, events
from mp_crm.records.registry import Registry
from mp_crm.records.storage import record_table
from tests.presentation_support import ENTITY, setup
from tests.replay_support import replay_key
from tests.test_access_postgres import BUSINESS, setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from datetime import datetime
    from uuid import UUID

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
EXPECTED_REPLAY_SECONDS = 7 * 24 * 60 * 60


def test_concurrent_replay_and_failed_save_are_atomic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_save = CommandReplayRepository.save

    async def fail_after_save(  # noqa: PLR0913 - replay persistence port
        repository: CommandReplayRepository,
        actor_id: UUID,
        operation: str,
        key: str,
        request_hash: str,
        response: dict[str, object],
    ) -> None:
        await original_save(
            repository, actor_id, operation, key, request_hash, response
        )
        message = "secret injected persistence input"
        raise SQLAlchemyError(message)

    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        path = f"/api/records/{BUSINESS}"
        body = {"modelRevision": case.model_revision, "values": {"name": "One"}}
        headers = case.admin_headers | {
            "Idempotency-Key": replay_key("parallel-create")
        }
        results = await asyncio.gather(
            *(client.post(path, headers=headers, json=body) for _ in range(3))
        )
        assert all(item.status_code == HTTPStatus.CREATED for item in results)
        assert all(item.json() == results[0].json() for item in results)
        replay = await client.post(path, headers=headers, json=body)
        assert replay.status_code == HTTPStatus.CREATED, replay.text
        assert replay.json() == results[0].json()
        conflict = await client.post(
            path, headers=headers, json=body | {"values": {"name": "Different"}}
        )
        assert conflict.status_code == HTTPStatus.CONFLICT, conflict.text
        async with harness.database.engine.connect() as connection:
            effects_before = await connection.scalar(
                select(func.count()).select_from(events)
            )
        for suppression in (
            {"X-MP-Ignore-N8n-Trigger": "true"},
            {"X-MP-Ignore-Workflows": "true"},
        ):
            changed_flags = await client.post(
                path, headers=headers | suppression, json=body
            )
            assert changed_flags.status_code == HTTPStatus.CONFLICT, changed_flags.text
        async with harness.database.engine.connect() as connection:
            assert (
                await connection.scalar(select(func.count()).select_from(events))
                == effects_before
            )
        with monkeypatch.context() as patch:
            patch.setattr(CommandReplayRepository, "save", fail_after_save)
            failed = await client.post(
                path,
                headers=case.admin_headers
                | {"Idempotency-Key": replay_key("rollback-create")},
                json=body,
            )
        assert failed.status_code == HTTPStatus.SERVICE_UNAVAILABLE, failed.text
        assert "secret injected" not in failed.text
        page = await client.post(path + "/query", headers=case.admin_headers, json={})
        assert page.json()["total"] == 1
        async with harness.database.engine.connect() as connection:
            keys = set(
                (await connection.execute(select(command_replays.c.idempotency_key)))
                .scalars()
                .all()
            )
        assert keys == {replay_key("parallel-create")}
        retry = await client.post(
            path,
            headers=case.admin_headers
            | {"Idempotency-Key": replay_key("rollback-create")},
            json=body,
        )
        assert retry.status_code == HTTPStatus.CREATED, retry.text
        assert retry.json()["id"] != results[0].json()["id"]

    run_http_scenario(scenario)


def test_real_postgres_unique_constraints_have_safe_class_specific_responses() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        cases = (
            (
                "record_IntegrityBusiness",
                "ix_IntegrityBusiness_nameUnique",
                "A record with these unique values already exists",
            ),
            (
                "rel_integrity_probe",
                "uq_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_target",
                "A unique relation endpoint is already occupied",
            ),
            (
                "mp_command_replay",
                "mp_command_replay_pkey",
                "Idempotency key conflicts with an existing request",
            ),
            (
                "unknown_integrity_probe",
                "unexpected_unique",
                "Record could not be saved",
            ),
        )
        # Each failure is produced by PostgreSQL rather than mocked diagnostics.
        for table_name, constraint_name, message in cases:
            table = Table(
                table_name,
                MetaData(),
                Column("value", Integer),
                UniqueConstraint("value", name=constraint_name),
            )
            async with harness.database.engine.begin() as connection:
                if table_name == "mp_command_replay":
                    await connection.run_sync(command_replays.drop)
                await connection.run_sync(table.create)
                await connection.execute(table.insert().values(value=11))
            with pytest.raises(IntegrityError) as failure:
                async with harness.database.engine.begin() as connection:
                    await connection.execute(table.insert().values(value=11))
            response = await expected_error(Request({"type": "http"}), failure.value)
            assert response.status_code == HTTPStatus.CONFLICT
            body = bytes(response.body).decode()
            assert message in body
            assert constraint_name not in body
            assert '"11"' not in body

    run_identity_scenario(scenario)


def test_query_http_rejects_invalid_semantics_across_record_table_and_kanban() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        paths = (
            f"/api/records/{ENTITY}/query",
            f"/api/views/{ENTITY}/table/query",
            f"/api/views/{ENTITY}/kanban/board",
            f"/api/views/{ENTITY}/kanban/cards",
        )
        invalid: tuple[dict[str, object], ...] = (
            {"sortDirection": "DESC"},
            {"sortDirection": "sideways"},
            {"sortDirection": "desc"},
            {"sortField": "", "sortDirection": "asc"},
            {"filters": [{"field": "name", "op": "unknown", "value": "secret-value"}]},
            {"filters": [{"logic": "and", "filters": []}]},
            {"filters": [{"field": "name", "op": "eq"}]},
            {"filters": [{"field": "name", "op": "is_null", "value": "secret-value"}]},
            {"filters": [False]},
            {"search": 1},
        )
        for path in paths:
            for query in invalid:
                response = await client.post(
                    path, headers=case.admin_headers, json=query
                )
                assert response.status_code == HTTPStatus.UNPROCESSABLE_CONTENT, (
                    path,
                    query,
                    response.text,
                )
                assert response.json()["error"]["code"] == "VALIDATION_FAILED"
                assert "secret-value" not in response.text
            if not path.endswith("/board"):
                for query in ({"limit": True}, {"limit": 101}, {"offset": -1}):
                    response = await client.post(
                        path, headers=case.admin_headers, json=query
                    )
                    assert response.status_code == HTTPStatus.UNPROCESSABLE_CONTENT
        valid = await client.post(
            paths[0],
            headers=case.admin_headers,
            json={"sortField": "name", "sortDirection": "desc", "search": "needle"},
        )
        assert valid.status_code == HTTPStatus.OK, valid.text

    run_http_scenario(scenario)


def test_openapi_matches_runtime_model_navigation_and_auth_faults(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    original_csrf = SessionRepository.add_csrf

    async def fail_after_csrf(
        repository: SessionRepository, session_id: UUID, digest: bytes, now: datetime
    ) -> None:
        await original_csrf(repository, session_id, digest, now)
        message = "private injected CSRF persistence input"
        raise SQLAlchemyError(message)

    async def fail_resources(_repository: ConfigurationRepository) -> dict[str, object]:
        message = "private navigation persistence input"
        raise SQLAlchemyError(message)

    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        document = (await client.get("/api/openapi.json")).json()
        error_schema = document["components"]["schemas"]["MpApiError"]
        assert error_schema["required"] == ["error"]
        paths = document["paths"]
        replay_contract = paths[f"/api/records/{BUSINESS}"]["post"]["x-mp-idempotency"]
        assert replay_contract["retentionSeconds"] == EXPECTED_REPLAY_SECONDS
        assert replay_contract["expiredCode"] == "IDEMPOTENCY_KEY_EXPIRED"
        assert replay_contract["legacy"] == "existing-unexpired-replay-only"
        assert replay_contract["policyRevisionFenced"] is True
        for path, method in (
            (f"/api/records/{BUSINESS}", "post"),
            (f"/api/records/{BUSINESS}/query", "post"),
            ("/api/ui/navigation", "get"),
            ("/api/auth/rotate", "post"),
            ("/api/auth/login", "post"),
        ):
            responses = paths[path][method]["responses"]
            for status in ("401", "403", "409", "422", "503"):
                assert responses[status]["content"]["application/json"]["schema"] == {
                    "$ref": "#/components/schemas/MpApiError"
                }
        assert (
            "Retry-After"
            in paths["/api/auth/login"]["post"]["responses"]["429"]["headers"]
        )
        stale = await client.post(
            f"/api/records/{BUSINESS}",
            headers=case.admin_headers,
            json={"modelRevision": "0" * 64, "values": {"name": "Not saved"}},
        )
        assert stale.status_code == HTTPStatus.CONFLICT
        assert stale.json()["error"]["code"] == "MODEL_VERSION_CONFLICT"
        anonymous = await client.get("/api/ui/navigation", headers={"Cookie": ""})
        assert anonymous.status_code == HTTPStatus.UNAUTHORIZED
        with monkeypatch.context() as patch:
            patch.setattr(ConfigurationRepository, "resources", fail_resources)
            navigation = await client.get("/api/ui/navigation")
        assert navigation.status_code == HTTPStatus.SERVICE_UNAVAILABLE
        assert navigation.json()["error"]["code"] == "SERVICE_UNAVAILABLE"
        assert "private navigation" not in navigation.text
        async with harness.database.engine.connect() as connection:
            definition = await (await harness.container.get(Registry)).get(
                connection, "User"
            )
        tables = authentication_tables(record_table(definition))
        async with harness.database.engine.connect() as connection:
            sessions = (await connection.execute(select(tables.sessions))).all()
            csrf = (await connection.execute(select(tables.csrf))).all()
        with monkeypatch.context() as patch:
            patch.setattr(SessionRepository, "add_csrf", fail_after_csrf)
            rotation = await client.post("/api/auth/rotate", headers=case.admin_headers)
        assert rotation.status_code == HTTPStatus.SERVICE_UNAVAILABLE, rotation.text
        assert "private injected" not in rotation.text
        assert "set-cookie" not in rotation.headers
        async with harness.database.engine.connect() as connection:
            assert (await connection.execute(select(tables.sessions))).all() == sessions
            assert (await connection.execute(select(tables.csrf))).all() == csrf
        assert (await client.get("/api/auth/me")).status_code == HTTPStatus.OK

    run_http_scenario(scenario)
