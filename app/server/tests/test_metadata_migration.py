import asyncio
import json
from pathlib import Path
from uuid import uuid4

import pytest

from mp_crm.core.configuration.backup_resources import (
    configuration_sections,
    merge_configuration,
)
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import (
    ConfigurationInvalidError,
    ConfigurationUnavailableError,
)
from mp_crm.core.configuration.json_source import canonical
from mp_crm.records.definitions import parse_definition
from mp_crm.resources.metadata_migration import migrate_resource_tree
from mp_crm.resources.source_archive import FileSourceArchive


def test_migration_writes_only_overrides_and_preserves_manual_edits(
    tmp_path: Path,
) -> None:
    base = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Project",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }
    factory = parse_definition(base)
    applied = ConfigurationBundle.parse(
        {
            "formatVersion": 3,
            "entities": [
                base
                | {
                    "fields": {
                        "name": {"type": "short_text", "required": True},
                        "ownerNote": {"type": "short_text"},
                    }
                }
            ],
            "layouts": [],
            "catalogs": [],
            "pipelines": [],
            "navigation": [],
            "translations": {
                "ru": {
                    "common": {},
                    "entities": {"Project": {"fields": {"ownerNote": "Примечание"}}},
                }
            },
        },
        installed=True,
    )
    (tmp_path / "current.json").write_text("uncommitted candidate")
    assert migrate_resource_tree(tmp_path, applied, [factory])
    objects = tmp_path / "metadata/objects/Project"
    assert not (objects / "definition.json").exists()
    assert set(json.loads((objects / "fields.json").read_bytes())) == {"ownerNote"}
    labels = objects / "i18n/ru.json"
    assert '  "fields": {' in labels.read_text(encoding="utf-8")
    labels.write_text("manual edit")
    assert not migrate_resource_tree(tmp_path, applied, [factory])
    assert labels.read_text() == "manual edit"


def test_installer_rebase_uses_old_factory_baseline_and_preserves_pending_edits(
    tmp_path: Path,
) -> None:
    document = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Project",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }
    old_factory = parse_definition(document)
    bundle: dict[str, object] = {
        "formatVersion": 3,
        "entities": [document],
        "layouts": [],
        "catalogs": [],
        "pipelines": [],
        "navigation": [],
        "translations": {},
    }
    before = ConfigurationBundle.parse(bundle, installed=True)
    asyncio.run(FileSourceArchive(tmp_path, [old_factory]).recover(before))
    nav = tmp_path / "metadata/navigation/main.json"
    nav.write_bytes(b"unfinished independent edit")
    updated = document | {"feedEnabled": False}
    applied = ConfigurationBundle.parse(
        bundle | {"entities": [updated]}, installed=True
    )
    assert before.digest != applied.digest
    store = FileSourceArchive(tmp_path, [parse_definition(updated)])
    asyncio.run(store.rebase_install(applied))
    assert asyncio.run(store.checkpoint()).digest == applied.digest
    assert not (tmp_path / "metadata/objects/Project/definition.json").exists()
    assert nav.read_bytes() == b"unfinished independent edit"
    conflict = ConfigurationBundle.parse(
        applied.payload() | {"navigation": None}, installed=True
    )
    with pytest.raises(ConfigurationInvalidError, match=r"navigation/main\.json"):
        asyncio.run(store.rebase_install(conflict))
    assert asyncio.run(store.checkpoint()).digest == applied.digest
    assert nav.read_bytes() == b"unfinished independent edit"


def test_old_user_labels_migrate_to_factory_areas_without_losing_manual_edits(
    tmp_path: Path,
) -> None:
    document: dict[str, object] = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Project",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }
    source: dict[str, object] = {
        "formatVersion": 3,
        "entities": [document],
        "layouts": [],
        "catalogs": [],
        "pipelines": [],
        "navigation": [],
        "translations": {
            "en": {
                "common": {"ui.metadataReload": "Reload now", "ui.save": "Keep"},
                "entities": {},
            }
        },
    }
    applied = ConfigurationBundle.parse(source, installed=True)
    store = FileSourceArchive(tmp_path, [parse_definition(document)])
    labels = tmp_path / "metadata/i18n/en/common.json"
    labels.parent.mkdir(parents=True)
    labels.write_bytes(
        b'{"ui.metadataReload":"Pending manual wording","ui.save":"Keep"}'
    )
    nav = tmp_path / "metadata/navigation/main.json"
    nav.parent.mkdir(parents=True)
    nav.write_bytes(b"[]")
    candidate, _ = asyncio.run(store.read(applied))
    assert json.loads(labels.read_bytes()) == {"save": "Keep"}
    area = labels.parent / "settings/metadata.json"
    assert json.loads(area.read_bytes()) == {"metadataReload": "Pending manual wording"}
    assert candidate.digest != applied.digest
    assert asyncio.run(store.checkpoint()).digest == applied.digest
    asyncio.run(store.prepare(applied, candidate, manual=True))
    asyncio.run(store.recover(candidate))
    assert asyncio.run(store.checkpoint()).digest == candidate.digest


def test_preferences_roundtrip_through_files_and_selective_archive(
    tmp_path: Path,
) -> None:
    document: dict[str, object] = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Project",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }
    source: dict[str, object] = {
        "formatVersion": 3,
        "entities": [document],
        "layouts": [],
        "catalogs": [],
        "pipelines": [],
        "navigation": None,
        "translations": {},
    }
    before = ConfigurationBundle.parse(source, installed=True)
    after = ConfigurationBundle.parse(
        before.payload() | {"preferences": {"theme": "dark"}}, installed=True
    )
    store = FileSourceArchive(tmp_path)
    asyncio.run(store.prepare(before, after))
    asyncio.run(store.recover(after))
    path = tmp_path / "metadata/settings/preferences.json"
    assert json.loads(path.read_bytes()) == {"theme": "dark"}
    assert asyncio.run(store.read(after))[0] == after
    backup = configuration_sections(after.payload())
    restored = merge_configuration(
        before.payload(), {"instancePreferences": backup["instancePreferences"]}
    )
    assert ConfigurationBundle.parse(restored, installed=True) == after
    assert merge_configuration(after.payload(), {})["preferences"] == {"theme": "dark"}
    asyncio.run(store.prepare(after, before))
    asyncio.run(store.recover(before))
    assert not path.exists()


def test_inherited_field_removal_persists_and_removing_the_override_resets_it(
    tmp_path: Path,
) -> None:
    subject = {"type": "short_text", "required": True}
    document: dict[str, object] = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Contact",
        "titleField": "name",
        "fields": {"name": subject, "optional": {"type": "integer"}},
    }
    source: dict[str, object] = {
        "formatVersion": 3,
        "entities": [document],
        "layouts": [],
        "catalogs": [],
        "pipelines": [],
        "navigation": None,
        "translations": {},
    }
    before = ConfigurationBundle.parse(source, installed=True)
    after = ConfigurationBundle.parse(
        source | {"entities": [document | {"fields": {"name": subject}}]},
        installed=True,
    )
    store = FileSourceArchive(tmp_path, [parse_definition(document)])
    asyncio.run(store.prepare(before, after))
    asyncio.run(store.recover(after))
    path = tmp_path / "metadata/objects/Contact/fields.json"
    assert json.loads(path.read_bytes()) == {"optional": None}
    assert asyncio.run(store.read(after))[0] == after
    path.unlink()
    assert asyncio.run(store.read(after))[0] == before


def test_workflow_draft_and_action_are_independent_files_and_archive_sections(
    tmp_path: Path,
) -> None:
    document: dict[str, object] = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Project",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }
    source: dict[str, object] = {
        "formatVersion": 3,
        "entities": [document],
        "layouts": [],
        "catalogs": [],
        "pipelines": [],
        "navigation": None,
        "translations": {},
    }
    before = ConfigurationBundle.parse(source, installed=True)
    workflow, action = str(uuid4()), str(uuid4())
    draft: dict[str, object] = {
        "id": workflow,
        "name": "Unfinished",
        "draft": {"nodes": []},
    }
    invocation: dict[str, object] = {
        "id": action,
        "definition": {"key": "launch", "label": "Start", "object_key": "Project"},
    }
    after = ConfigurationBundle.parse(
        before.payload() | {"workflows": [draft], "workflowActions": [invocation]},
        installed=True,
    )
    store = FileSourceArchive(tmp_path)
    asyncio.run(store.prepare(before, after))
    asyncio.run(store.recover(after))
    assert (
        json.loads((tmp_path / "metadata/workflows" / f"{workflow}.json").read_bytes())
        == draft
    )
    action_path = tmp_path / "metadata/workflow-actions" / f"{action}.json"
    assert json.loads(action_path.read_bytes())["definition"]["label"] == "Start"
    assert asyncio.run(store.read(after))[0] == after
    backup = configuration_sections(after.payload())
    selected = {
        key: backup[key]
        for key in (f"workflowDraft:{workflow}", f"workflowAction:{action}")
    }
    assert (
        ConfigurationBundle.parse(
            merge_configuration(before.payload(), selected), installed=True
        )
        == after
    )


@pytest.mark.parametrize("committed", [True, False])
def test_preupgrade_recovery_resolves_v3_intent_before_adopting_v4_workflows(
    tmp_path: Path,
    *,
    committed: bool,
) -> None:
    document: dict[str, object] = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Project",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }
    source: dict[str, object] = {
        "formatVersion": 3,
        "entities": [document],
        "layouts": [],
        "catalogs": [],
        "pipelines": [],
        "navigation": None,
        "translations": {},
    }
    store = FileSourceArchive(tmp_path)
    initial = ConfigurationBundle.parse(source, installed=True)
    asyncio.run(store.recover(initial))
    old = initial.payload()
    for key in ("preferences", "workflows", "workflowActions"):
        del old[key]
    old["formatVersion"] = 3
    previous = ConfigurationBundle(canonical(old, aggregate=True))
    candidate = ConfigurationBundle(
        canonical(old | {"navigation": list[object]()}, aggregate=True)
    )
    pointer = tmp_path / ".applied.json"
    pointer.write_bytes(
        json.dumps({"formatVersion": 3, "sourceDigest": previous.digest}).encode()
    )
    assert asyncio.run(store.checkpoint()) == previous
    asyncio.run(store.prepare(previous, candidate))
    # Restart into the new code with the old DB commit decision and pending journal.
    recovered = FileSourceArchive(tmp_path)
    asyncio.run(recovered.recover_pending(candidate.digest if committed else None))
    selected = candidate if committed else previous
    assert asyncio.run(recovered.checkpoint()) == selected
    workflow = str(uuid4())
    upgraded = ConfigurationBundle.parse(
        initial.payload()
        | {
            "navigation": selected.payload()["navigation"],
            "workflows": [
                {"id": workflow, "name": "Migrated draft", "draft": dict[str, object]()}
            ],
        },
        installed=True,
    )
    asyncio.run(recovered.rebase_install(upgraded))
    assert asyncio.run(recovered.read(upgraded))[0] == upgraded
    assert (tmp_path / "metadata/navigation/main.json").exists() is committed
    assert (tmp_path / "metadata/workflows" / f"{workflow}.json").exists()
    assert not (tmp_path / ".publication.json").exists()


def test_v3_current_json_cannot_replace_committed_v4_workflow_draft(
    tmp_path: Path,
) -> None:
    document: dict[str, object] = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Project",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }
    legacy: dict[str, object] = {
        "formatVersion": 3,
        "entities": [document],
        "layouts": [],
        "catalogs": [],
        "pipelines": [],
        "navigation": [],
        "translations": {},
    }
    old_path = tmp_path / "current.json"
    old_path.write_text(json.dumps(legacy))
    workflow = str(uuid4())
    applied = ConfigurationBundle.parse(
        legacy
        | {
            "formatVersion": 4,
            "preferences": dict[str, object](),
            "navigation": None,
            "workflows": [
                {"id": workflow, "name": "Real draft", "draft": dict[str, object]()}
            ],
        },
        installed=True,
    )
    store = FileSourceArchive(tmp_path)
    asyncio.run(store.rebase_install(applied))
    assert asyncio.run(store.read(applied))[0] == applied
    assert not old_path.exists()
    assert not (tmp_path / "metadata/navigation/main.json").exists()
    assert (
        json.loads((tmp_path / "metadata/workflows" / f"{workflow}.json").read_bytes())[
            "name"
        ]
        == "Real draft"
    )


def test_upgrade_verifies_unversioned_preferences_only_v4_stamp(tmp_path: Path) -> None:
    document: dict[str, object] = {
        "formatVersion": 2,
        "persistence": "physical",
        "key": "Project",
        "titleField": "name",
        "fields": {"name": {"type": "short_text", "required": True}},
    }
    source: dict[str, object] = {
        "formatVersion": 4,
        "entities": [document],
        "layouts": [],
        "catalogs": [],
        "pipelines": [],
        "navigation": None,
        "translations": {},
        "preferences": {},
    }
    current = ConfigurationBundle.parse(source, installed=True)
    old = current.payload()
    for key in ("workflows", "workflowActions"):
        del old[key]
    previous = ConfigurationBundle(canonical(old, aggregate=True))
    store = FileSourceArchive(tmp_path)
    asyncio.run(store.recover(current))
    pointer = tmp_path / ".applied.json"
    pointer.write_text(json.dumps({"sourceDigest": previous.digest}))
    assert asyncio.run(store.checkpoint()) == previous
    # Lossy reconstruction, even with an otherwise matching old marker, must fail.
    extra = tmp_path / ".applied/workflows" / f"{uuid4()}.json"
    extra.parent.mkdir()
    extra.write_text(
        json.dumps({"value": {"id": extra.stem, "name": "New", "draft": {}}})
    )
    with pytest.raises(ConfigurationUnavailableError):
        asyncio.run(store.checkpoint())
    extra.unlink()
    asyncio.run(store.rebase_install(current))
    assert asyncio.run(store.checkpoint()) == current
    assert asyncio.run(store.read(current))[0] == current
