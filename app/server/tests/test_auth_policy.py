"""Pure token, browser-origin and command-contract tests; no PostgreSQL."""

import asyncio
from dataclasses import replace
from datetime import timedelta
from http import HTTPStatus

import httpx
import pytest
from fastapi import Request
from fastapi.testclient import TestClient
from pydantic import ValidationError

from mp_crm.api.auth_policy import AuthHttpPolicy
from mp_crm.api.auth_schemas import (
    CreateUserRequest,
    LoginRequest,
    ResetPasswordRequest,
)
from mp_crm.bootstrap import create_app
from mp_crm.bootstrap.container import create_container
from mp_crm.core.auth.errors import CsrfRejectedError
from mp_crm.core.auth.origin import normalized_origin
from mp_crm.core.auth.policy import AuthenticationPolicy
from mp_crm.core.config import Settings
from mp_crm.security.auth_tokens import (
    create_token,
    throttle_digest,
    token_digest,
    valid_token,
)

SHA256_BYTES = 32


def _request(headers: dict[str, str]) -> Request:
    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/api/auth/login",
            "headers": [
                (key.lower().encode(), value.encode()) for key, value in headers.items()
            ],
        }
    )


async def _configured_http_policy(settings: Settings) -> AuthHttpPolicy:
    container = create_container(settings)
    try:
        return await container.get(AuthHttpPolicy)
    finally:
        await container.close()


def test_opaque_tokens_and_domain_separated_hashes() -> None:
    first, second = create_token(), create_token()
    assert first != second
    assert valid_token(first)
    assert valid_token(second)
    assert token_digest(first) == token_digest(first)
    assert len(token_digest(first)) == SHA256_BYTES
    assert throttle_digest("account", "same") != throttle_digest("address", "same")
    for invalid in (None, "", first + "=", first + "x", "a" * 42, "🧪" * 43):
        assert not valid_token(invalid)


def test_origin_accepts_only_exact_configured_site() -> None:
    policy = AuthHttpPolicy(
        "https://crm.example.com", "mp_crm_python_session", secure_cookie=True
    )
    policy.require_origin(_request({"Origin": "https://crm.example.com"}))
    policy.require_origin(_request({"Referer": "https://crm.example.com/users?tab=2"}))
    policy.require_origin(_request({}), mutation=False)
    for headers in (
        {},
        {"Origin": "null"},
        {"Origin": "https://crm.example.com.evil.example"},
        {"Origin": "http://crm.example.com"},
        {"Origin": "https://crm.example.com:444"},
        {"Origin": "https://crm.example.com", "Sec-Fetch-Site": "cross-site"},
        {"Referer": "https://crm.example.com@evil.example/"},
    ):
        with pytest.raises(CsrfRejectedError):
            policy.require_origin(_request(headers))


def test_initial_setup_rejects_cross_origin_claim_before_database_access() -> None:
    async def claim() -> None:
        app = create_app(Settings())
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://127.0.0.1:3201"
        ) as client:
            response = await client.post(
                "/api/auth/setup",
                headers={"Origin": "https://unrelated.example.com"},
                json={
                    "email": "claim@example.com",
                    "displayName": "First administrator",
                    "password": "correct horse battery staple",
                },
            )
        assert response.status_code == HTTPStatus.FORBIDDEN

    asyncio.run(claim())


@pytest.mark.parametrize("configured_host", ["localhost", "127.0.0.1"])
def test_development_loopback_aliases_share_cors_and_auth_origin_checks(
    configured_host: str,
) -> None:
    origin = f"http://{configured_host}:3200"
    settings = Settings.model_validate(
        {"env": "development", "auth_web_origin": origin}
    )
    policy = asyncio.run(_configured_http_policy(settings))
    client = TestClient(create_app(settings))
    assert policy.origin == origin
    for allowed in ("http://localhost:3200", "http://127.0.0.1:3200"):
        policy.require_origin(_request({"Origin": allowed}))
        preflight = client.options(
            "/api/auth/login",
            headers={"Origin": allowed, "Access-Control-Request-Method": "POST"},
        )
        assert preflight.status_code == HTTPStatus.OK
        assert preflight.headers["Access-Control-Allow-Origin"] == allowed

    for rejected in ("http://127.0.0.1:3300", "http://localhost.example.com:3200"):
        with pytest.raises(CsrfRejectedError):
            policy.require_origin(_request({"Origin": rejected}))
        preflight = client.options(
            "/api/auth/login",
            headers={"Origin": rejected, "Access-Control-Request-Method": "POST"},
        )
        assert "Access-Control-Allow-Origin" not in preflight.headers


def test_production_does_not_expand_a_configured_loopback_origin() -> None:
    settings = Settings.model_validate(
        {"env": "production", "auth_web_origin": "https://localhost:3200"}
    )
    policy = asyncio.run(_configured_http_policy(settings))
    with pytest.raises(CsrfRejectedError):
        policy.require_origin(_request({"Origin": "https://127.0.0.1:3200"}))


def test_origin_config_rejects_paths_wildcards_and_credentials() -> None:
    assert normalized_origin("https://CRM.example.com:443") == "https://crm.example.com"
    for invalid in (
        "*",
        "null",
        "https://user@crm.example.com",
        "https://crm.example.com/path",
        "https://crm.example.com?x=1",
    ):
        with pytest.raises(ValueError, match="Origin must"):
            normalized_origin(invalid)
    with pytest.raises(ValidationError):
        Settings.model_validate(
            {"env": "production", "auth_web_origin": "http://crm.example.com"}
        )


def test_session_policy_requires_compatible_timeouts() -> None:
    with pytest.raises(ValueError, match="Absolute session timeout"):
        replace(AuthenticationPolicy(), absolute_timeout=timedelta(minutes=10))
    with pytest.raises(ValidationError):
        Settings.model_validate(
            {"session_idle_minutes": 120, "session_absolute_hours": 1}
        )


def test_command_contracts_do_not_accept_actor_or_admin_flags() -> None:
    payload = {
        "email": "user@example.com",
        "displayName": "User",
        "password": "long testing password",
    }
    for extra in (
        {"actorId": "x"},
        {"isSystemAdministrator": True},
        {"password_hash": "x"},
    ):
        with pytest.raises(ValidationError):
            CreateUserRequest.model_validate(payload | extra)
    with pytest.raises(ValidationError):
        ResetPasswordRequest.model_validate(
            {"expectedVersion": True, "password": payload["password"]}
        )
    parsed = LoginRequest.model_validate(
        {"email": "user@example.com", "password": payload["password"]}
    )
    assert payload["password"] not in repr(parsed)
