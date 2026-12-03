"""Pipeline schema commands cross the actual runtime/publisher SQL role boundary."""

from __future__ import annotations

from contextlib import AsyncExitStack
from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import httpx
import pytest

from mp_crm.bootstrap.application import create_app
from mp_crm.bootstrap.publisher_cli import create_publisher_app
from mp_crm.records.definitions import parse_definition
from mp_crm.records.schema import SchemaApplier
from tests.replay_support import replay_key
from tests.test_auth_postgres import ORIGIN, create_test_user, login_client
from tests.test_database_roles_postgres import denied, run_roles_scenario
from tests.test_pipelines import document

if TYPE_CHECKING:
    from pathlib import Path

    from tests.test_database_roles_postgres import RoleHarness

pytestmark = pytest.mark.integration
OBJECT = "PipelineExample"
PATH = f"/api/pipelines/{OBJECT}"
INITIAL_AND_TRANSITION = 2


async def lifecycle(client: httpx.AsyncClient, csrf: str) -> dict[str, object]:
    headers = {"X-CSRF-Token": csrf, "Idempotency-Key": replay_key("activate-pipeline")}
    metadata = await client.get(f"/api/metadata/objects/{OBJECT}")
    created = await client.post(
        f"/api/records/{OBJECT}",
        json={
            "modelRevision": metadata.json()["modelRevision"],
            "values": {"name": "Existing record"},
        },
        headers=headers,
    )
    assert created.status_code == HTTPStatus.CREATED, created.text
    blocked = await client.post(PATH + "/activate", json={})
    assert blocked.status_code == HTTPStatus.FORBIDDEN, blocked.text
    activated = await client.post(PATH + "/activate", json={}, headers=headers)
    assert activated.status_code == HTTPStatus.OK, activated.text
    config = cast("dict[str, object]", activated.json())
    for locale, expected in (("ru", "Пайплайн"), ("en", "Pipeline")):
        translated = await client.get(f"/api/ui/translations/{locale}")
        assert translated.status_code == HTTPStatus.OK, translated.text
        assert translated.json()["entities"][OBJECT]["fields"]["pipeline"] == expected
    repeated = await client.post(PATH + "/activate", json={}, headers=headers)
    assert repeated.status_code == HTTPStatus.OK, repeated.text
    assert repeated.json() == config
    state_path = f"{PATH}/records/{created.json()['id']}"
    baseline = await client.get(state_path)
    assert baseline.status_code == HTTPStatus.OK, baseline.text
    assert len(baseline.json()["history"]) == 1
    assert baseline.json()["history"][0]["source"] == "activation"
    models = cast("list[dict[str, object]]", config["pipelines"])
    stages = cast("list[dict[str, object]]", models[0]["stages"])
    stages[0]["label"] = "Renamed initial stage"
    payload = {key: value for key, value in config.items() if key != "revision"}
    payload["expectedRevision"] = config["revision"]
    blocked_save = await client.put(PATH, json=payload)
    assert blocked_save.status_code == HTTPStatus.FORBIDDEN, blocked_save.text
    saved = await client.put(PATH, json=payload, headers=headers)
    assert saved.status_code == HTTPStatus.OK, saved.text
    assert saved.json()["revision"] == INITIAL_AND_TRANSITION
    stale = await client.put(PATH, json=payload, headers=headers)
    assert stale.status_code == HTTPStatus.CONFLICT, stale.text
    await runtime_transition(client, headers, created.json()["id"], stages)
    return payload


async def runtime_transition(
    client: httpx.AsyncClient,
    headers: dict[str, str],
    record_id: str,
    stages: list[dict[str, object]],
) -> None:
    record_path = f"/api/records/{OBJECT}/{record_id}"
    current = await client.get(record_path)
    assert current.status_code == HTTPStatus.OK, current.text
    target = next(stage for stage in stages if stage["role"] == "normal")
    transitioned = await client.patch(
        record_path,
        headers=headers,
        json={
            "expectedVersion": current.json()["version"],
            "modelRevision": current.json()["modelRevision"],
            "values": {"status": target["key"]},
        },
    )
    assert transitioned.status_code == HTTPStatus.OK, transitioned.text
    state = await client.get(f"{PATH}/records/{record_id}")
    assert state.status_code == HTTPStatus.OK, state.text
    assert state.json()["currentStageId"] == target["id"]
    assert len(state.json()["history"]) == INITIAL_AND_TRANSITION


async def authorization(client: httpx.AsyncClient, payload: dict[str, object]) -> None:
    csrf, _ = await login_client(client)
    await create_test_user(client, csrf)
    member_csrf, _ = await login_client(client, "member@example.com")
    headers = {"X-CSRF-Token": member_csrf}
    activated = await client.post(PATH + "/activate", json={}, headers=headers)
    assert activated.status_code == HTTPStatus.FORBIDDEN, activated.text
    saved = await client.put(PATH, json=payload, headers=headers)
    assert saved.status_code == HTTPStatus.FORBIDDEN, saved.text


def test_pipeline_activation_and_save_use_isolated_publisher(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def scenario(case: RoleHarness) -> None:
        await case.install_runtime(tmp_path)
        applier = await case.publisher_container.get(SchemaApplier)
        async with case.publisher.engine.begin() as connection:
            await applier.apply_definitions(connection, [parse_definition(document())])
        publisher = create_publisher_app(case.publisher_settings)
        case.runtime_settings.publisher_url = "http://publisher.internal"
        runtime = create_app(case.runtime_settings)

        def publisher_client(**kwargs: object) -> httpx.AsyncClient:
            del kwargs
            return httpx.AsyncClient(
                transport=httpx.ASGITransport(app=publisher),
                base_url="http://publisher.internal",
                trust_env=False,
            )

        monkeypatch.setattr(
            "mp_crm.api.publication_proxy.AsyncClient", publisher_client
        )
        async with AsyncExitStack() as stack:
            await stack.enter_async_context(runtime.router.lifespan_context(runtime))
            await stack.enter_async_context(
                publisher.router.lifespan_context(publisher)
            )
            client = await stack.enter_async_context(
                httpx.AsyncClient(
                    transport=httpx.ASGITransport(app=runtime),
                    base_url=ORIGIN,
                    headers={"Origin": ORIGIN},
                    trust_env=False,
                )
            )
            csrf, _ = await login_client(client)
            payload = await lifecycle(client, csrf)
            await authorization(client, payload)
            async with publisher_client() as internal:
                unauthenticated = await internal.post(
                    PATH + "/activate", json={}, headers={"Origin": ORIGIN}
                )
                assert unauthenticated.status_code == HTTPStatus.UNAUTHORIZED
                assert (await internal.get(PATH)).status_code == HTTPStatus.NOT_FOUND
        await denied(
            case.runtime, "UPDATE mp_pipeline_configuration SET revision=revision"
        )
        await denied(case.runtime, "DELETE FROM mp_pipeline_history")
        await denied(case.publisher, "DELETE FROM mp_pipeline_history")

    run_roles_scenario(scenario)
