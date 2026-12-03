"""Shared phone defaults are authenticated, authorized and revision guarded."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.fields.phone_defaults import country_for_zone
from mp_crm.records.writer import RecordWriter
from tests.presentation_support import apply
from tests.test_auth_postgres import create_test_user, login_client, run_http_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def test_defaults_http_revision_and_writer_inheritance() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        assert (
            await client.get("/api/configuration/phone-defaults")
        ).status_code == HTTPStatus.UNAUTHORIZED
        csrf, _ = await login_client(client)
        previous = await client.get("/api/configuration/phone-defaults")
        assert previous.status_code == HTTPStatus.OK
        state = previous.json()
        payload = {
            "expectedRevision": state["revision"],
            "defaultCountry": "RU",
            "displayFormat": "spaced",
        }
        saved = await client.put(
            "/api/configuration/phone-defaults",
            json=payload,
            headers={"X-CSRF-Token": csrf},
        )
        assert saved.status_code == HTTPStatus.OK, saved.text
        assert saved.json()["defaultCountry"] == "RU"
        conflict = await client.put(
            "/api/configuration/phone-defaults",
            json=payload,
            headers={"X-CSRF-Token": csrf},
        )
        assert conflict.status_code == HTTPStatus.CONFLICT
        await apply(
            harness,
            {
                "formatVersion": 2,
                "key": "PhoneExample",
                "titleField": "name",
                "fields": {"name": {"type": "short_text"}, "phone": {"type": "phone"}},
            },
        )
        writer = await harness.container.get(RecordWriter)
        created = await writer.create(
            "PhoneExample", {"name": "Domestic", "phone": "9876543210"}
        )
        assert created.values["phone"] == "+79876543210"
        updated = await writer.update(
            "PhoneExample", created.id, created.version, {"phone": "(987) 654 32 11"}
        )
        assert updated.values["phone"] == "+79876543211"
        await create_test_user(client, csrf)
        member_csrf, _ = await login_client(client, "member@example.com")
        readable = await client.get("/api/configuration/phone-defaults")
        assert readable.status_code == HTTPStatus.OK
        denied = await client.put(
            "/api/configuration/phone-defaults",
            json={**payload, "expectedRevision": saved.json()["revision"]},
            headers={"X-CSRF-Token": member_csrf},
        )
        assert denied.status_code == HTTPStatus.FORBIDDEN
        assert (await client.get("/api/configuration/phone-defaults")).json() == (
            readable.json()
        )

    run_http_scenario(scenario)


def test_timezone_country_inference_never_guesses_for_shared_or_utc_zone() -> None:
    table = (
        "RU\t+5545+03735\tEurope/Moscow\n"
        "US\t+404251-0740023\tAmerica/New_York\n"
        "BE,DE\t+0000+00000\tEurope/Shared\n"
    )
    assert country_for_zone("Europe/Moscow", table) == "RU"
    assert country_for_zone("America/New_York", table) == "US"
    assert country_for_zone("Europe/Shared", table) is None
    assert country_for_zone("UTC", table) is None
