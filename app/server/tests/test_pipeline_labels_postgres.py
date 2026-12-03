"""Generated pipeline labels use configuration translations and preserve overrides."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING, cast

import pytest

from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.pipelines.administration import PipelineAdministration
from mp_crm.pipelines.metadata import default_pipeline
from mp_crm.pipelines.models import PipelineConfiguration
from mp_crm.presentation.preference_service import UserPreferences
from mp_crm.records.definitions import parse_definition
from tests.test_access_postgres import setup_access_scenario
from tests.test_auth_postgres import run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_pipelines import document

if TYPE_CHECKING:
    from pathlib import Path
    from uuid import UUID

    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OBJECT = "PipelineExample"


def test_omitted_pipeline_actions_use_metadata_on_create_and_keep_saved_values() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup_access_scenario(client, harness)
        source = document()
        await apply_test_definitions(harness, [source])
        preferences = await harness.container.get(UserPreferences)
        before = await preferences.get(case.admin_id)
        await preferences.replace(case.admin_id, before.version, {"language": "en"})
        settings = await harness.container.get(ConfigurationAdministration)
        bundle = cast(
            "dict[str, object]", (await settings.export(case.admin_id))["bundle"]
        )
        dictionary = cast("dict[str, dict[str, object]]", bundle["translations"])
        english = dictionary.setdefault("en", {"common": {}, "entities": {}})
        cast("dict[str, str]", english["common"])["ui.pipelinesReopenAction"] = (
            "Review again"
        )
        await publish(settings, case.admin_id, bundle)
        model = default_pipeline(parse_definition(source), "status").model_dump(
            mode="json",
            by_alias=True,
            exclude={"success_label", "failure_label", "reopen_label"},
        )
        key = f"/api/pipelines/{OBJECT}"
        initial = await client.put(
            key,
            headers=case.admin_headers,
            json={
                "expectedRevision": 0,
                "pipelines": [{**model, "successLabel": "File"}],
            },
        )
        assert initial.status_code == HTTPStatus.OK, initial.text
        pipeline = initial.json()["pipelines"][0]
        assert (
            pipeline["successLabel"],
            pipeline["failureLabel"],
            pipeline["reopenLabel"],
        ) == ("File", "Cancel", "Review again")
        latest = await preferences.get(case.admin_id)
        await preferences.replace(case.admin_id, latest.version, {"language": "ru"})
        restored = await client.put(
            key,
            headers=case.admin_headers,
            json={"expectedRevision": initial.json()["revision"], "pipelines": [model]},
        )
        assert restored.status_code == HTTPStatus.OK, restored.text
        assert restored.json()["pipelines"][0]["successLabel"] == "File"
        assert restored.json()["pipelines"][0]["reopenLabel"] == "Review again"

    run_http_scenario(scenario)


def labels(bundle: dict[str, object], locale: str) -> dict[str, str]:
    translations = cast("dict[str, dict[str, object]]", bundle["translations"])
    entities = cast("dict[str, dict[str, object]]", translations[locale]["entities"])
    return cast("dict[str, str]", entities[OBJECT]["fields"])


async def publish(
    service: ConfigurationAdministration, actor: UUID, bundle: dict[str, object]
) -> None:
    preview = await service.preview(actor, bundle)
    await service.publish(
        actor,
        bundle,
        expected_revision=str(preview["baseRevision"]),
        expected_source_digest=str(preview["sourceDigest"]),
    )


@pytest.mark.parametrize("existing_status", [False, True])
def test_pipeline_labels_preserve_bound_enum_and_later_custom_translations(
    tmp_path: Path, *, existing_status: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        actor = await harness.bootstrap()
        source = document()
        if existing_status:
            cast("dict[str, object]", source["fields"])["status"] = {
                "type": "enum",
                "config": {"options": ["queued", "working"]},
            }
        await apply_test_definitions(harness, [source])
        administration = await harness.container.get(ConfigurationAdministration)
        original = cast(
            "dict[str, object]", (await administration.export(actor.id))["bundle"]
        )
        original["translations"] = {
            locale: {
                "common": (
                    {
                        "ui.pipelinesStageNew": "Вход в процесс",
                        "ui.pipelinesReopenAction": "Вернуть в работу",
                    }
                    if locale == "ru"
                    else {}
                ),
                "entities": {
                    OBJECT: {
                        "singular": "Existing entity",
                        "fields": {
                            "name": "Existing title",
                            **({"status": "Existing state"} if existing_status else {}),
                        },
                    }
                },
            }
            for locale in ("ru", "en")
        }
        await publish(administration, actor.id, original)
        pipelines = await harness.container.get(PipelineAdministration)
        activated = await pipelines.activate(
            actor.id, OBJECT, "status" if existing_status else None
        )
        config = PipelineConfiguration.model_validate(
            {key: value for key, value in activated.items() if key != "revision"}
        )
        if not existing_status:
            assert config.default.start.label == "Вход в процесс"
        assert config.default.reopen_label == "Вернуть в работу"
        exported = cast(
            "dict[str, object]", (await administration.export(actor.id))["bundle"]
        )
        assert labels(exported, "ru") == {
            "name": "Existing title",
            "status": "Existing state" if existing_status else "Статус",
            "pipeline": "Пайплайн",
            "stageEnteredAt": "Дата входа на стадию",
            "stageDuration": "Время на стадии",
        }
        assert labels(exported, "en")["stageEnteredAt"] == "Stage entry time"
        assert labels(exported, "en")["status"] == (
            "Existing state" if existing_status else "Status"
        )
        await assert_custom_labels_survive(
            administration, pipelines, actor.id, exported, config
        )

    run_identity_scenario(scenario)


async def assert_custom_labels_survive(
    administration: ConfigurationAdministration,
    pipelines: PipelineAdministration,
    actor: UUID,
    exported: dict[str, object],
    config: PipelineConfiguration,
) -> None:
    labels(exported, "ru")["pipeline"] = "Наш процесс"
    labels(exported, "en")["pipeline"] = "Our process"
    await publish(administration, actor, exported)
    model = config.default
    renamed = model.model_copy(
        update={
            "stages": tuple(
                stage.model_copy(update={"label": "Renamed stage"})
                if stage.id == model.start.id
                else stage
                for stage in model.stages
            )
        }
    )
    await pipelines.put(
        actor, OBJECT, config.model_copy(update={"pipelines": (renamed,)}), 1
    )
    again = cast("dict[str, object]", (await administration.export(actor))["bundle"])
    assert labels(again, "ru")["pipeline"] == "Наш процесс"
    assert labels(again, "en")["pipeline"] == "Our process"
    entities = cast("list[dict[str, object]]", again["entities"])
    entity = next(item for item in entities if item["key"] == OBJECT)
    cast("dict[str, object]", entity["fields"])["notes"] = {"type": "long_text"}
    await publish(administration, actor, again)
    final = cast("dict[str, object]", (await administration.export(actor))["bundle"])
    assert labels(final, "ru")["pipeline"] == "Наш процесс"
    assert labels(final, "en")["pipeline"] == "Our process"
