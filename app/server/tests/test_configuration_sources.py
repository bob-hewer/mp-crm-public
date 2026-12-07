"""Deferred pure source, filesystem and OpenAPI projection acceptance."""

from __future__ import annotations

import asyncio
import json
from copy import deepcopy
from pathlib import Path
from typing import cast
from uuid import uuid4

import pytest

from mp_crm.api.openapi_projection import build_openapi
from mp_crm.core.configuration.administration import prepare_candidate_bundle
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    ConfigurationInvalidError,
    ConfigurationUnavailableError,
)
from mp_crm.core.configuration.json_source import canonical
from mp_crm.core.configuration.lifecycle import LifecycleCommand, lifecycle_bundle
from mp_crm.core.configuration.projection import (
    project_navigation,
    project_translations,
)
from mp_crm.core.configuration.resource_validation import (
    navigation,
    safe_target,
    translations,
)
from mp_crm.resources.metadata_file_io import (
    encode_resource,
    read_bytes,
    resource_limit,
    write_bytes,
)
from mp_crm.resources.source_archive import FileSourceArchive
from mp_crm.resources.source_repair import parse_source
from tests.value_assertions import nested_value

CONFIDENTIAL_LABEL = "Confidential salary"


def _bundle() -> dict[str, object]:
    return {
        "formatVersion": 1,
        "entities": [
            {
                "formatVersion": 2,
                "persistence": "physical",
                "key": "Example",
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text", "required": True},
                    "secret": {"type": "short_text"},
                },
            }
        ],
        "layouts": [],
        "navigation": None,
        "translations": {},
    }


def test_source_digest_is_order_independent_but_not_value_independent() -> None:
    source = _bundle()
    reordered = dict(reversed(list(source.items())))
    assert (
        ConfigurationBundle.parse(source).digest
        == ConfigurationBundle.parse(reordered).digest
    )
    changed = deepcopy(source)
    changed["navigation"] = []
    assert (
        ConfigurationBundle.parse(source).digest
        != ConfigurationBundle.parse(changed).digest
    )


def test_calendar_mapping_survives_portable_bundle_roundtrip() -> None:
    source = _bundle()
    entity = cast("dict[str, object]", nested_value(source, "entities", 0))
    fields = cast("dict[str, object]", entity["fields"])
    fields["startsAt"] = {"type": "datetime"}
    fields["endsAt"] = {"type": "datetime"}
    calendar = {
        "enabled": True,
        "startField": "startsAt",
        "endField": "endsAt",
        "defaultView": "month",
    }
    entity["ui"] = {"recordViews": {"calendar": calendar}}

    exported = ConfigurationBundle.parse(source)
    imported = ConfigurationBundle.parse(exported.payload())
    assert imported.source == exported.source
    assert (
        nested_value(imported.payload(), "entities", 0, "ui", "recordViews", "calendar")
        == calendar
    )

    changed = deepcopy(imported.payload())
    changed_calendar = cast(
        "dict[str, object]",
        nested_value(changed, "entities", 0, "ui", "recordViews", "calendar"),
    )
    changed_calendar["defaultView"] = "week"
    assert ConfigurationBundle.parse(changed).digest != imported.digest


@pytest.mark.parametrize(
    "change",
    [
        {"formatVersion": True},
        {"formatVersion": 2},
        {"entities": []},
        {"path": "../../private"},
        {"templates": ["eval()"]},
        {"translations": []},
    ],
)
def test_source_rejects_unknown_versions_paths_and_non_json_shapes(
    change: dict[str, object],
) -> None:
    with pytest.raises(ConfigurationInvalidError):
        ConfigurationBundle.parse(_bundle() | change)


def test_source_rejects_duplicated_entities() -> None:
    source = _bundle()
    source["entities"] = cast("list[object]", source["entities"]) * 2
    with pytest.raises(ConfigurationInvalidError):
        ConfigurationBundle.parse(source)


@pytest.mark.parametrize("value", [float("nan"), float("inf"), object()])
def test_source_rejects_non_json_values(value: object) -> None:
    with pytest.raises(ConfigurationInvalidError):
        canonical({"value": value})


def test_source_depth_and_size_are_bounded() -> None:
    value: object = None
    for _ in range(55):
        value = [value]
    with pytest.raises(ConfigurationInvalidError):
        canonical(value)
    with pytest.raises(ConfigurationInvalidError):
        canonical("x" * 1_048_577)


@pytest.mark.parametrize(
    "target",
    [
        "javascript:alert(1)",
        "data:text/html,a",
        "//example.com",
        "/%2fexample.com",
        "/a\\b",
        "https://user:secret@example.com/",
        "https://example.com:bad/",
        "/a\nb",
    ],
)
def test_navigation_rejects_unsafe_links(target: str) -> None:
    with pytest.raises(ConfigurationInvalidError):
        safe_target(target)


@pytest.mark.parametrize(
    "target",
    [
        "/records/Example",
        "https://example.com/a?b=c",
        "mailto:test@example.com",
        "tel:+12345",
    ],
)
def test_navigation_accepts_explicit_allowed_targets(target: str) -> None:
    assert safe_target(target) == target


_FOLDER_ID = "00000000000000000000000000000001"
_FOLDER = {"id": _FOLDER_ID, "kind": "folder", "label": " Records ", "parentId": None}


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        ({"id": 1, "extra": "private"}, "Invalid configuration bundle"),
        ({"id": 1, "kind": "other"}, "Navigation identifier must be a UUID"),
        ({"kind": [], "label": 1}, "Unknown navigation kind"),
        (
            {"label": "a\tb", "parentId": 1, "target": None},
            "Resource label contains control characters",
        ),
        (
            {"parentId": 1, "target": None, "icon": None},
            "Navigation identifier must be a UUID",
        ),
        ({"icon": None, "color": 10}, "Folder icon is invalid"),
        ({"color": 10}, "Folder color is invalid"),
        (
            {"target": None, "icon": None},
            "Navigation groups cannot reference objects or links",
        ),
        ({"kind": "section", "color": None}, "Only folders support icon and color"),
        ({"kind": "object", "objectKey": 1}, "Navigation references an unknown entity"),
        (
            {"kind": "object", "objectKey": "Missing", "color": None},
            "Navigation references an unknown entity",
        ),
        (
            {"kind": "object", "objectKey": "Example", "icon": None},
            "Only folders support icon and color",
        ),
        (
            {"kind": "link", "objectKey": None, "target": 1},
            "Invalid configuration bundle",
        ),
        ({"kind": "link", "icon": None}, "Navigation target is invalid"),
        (
            {"kind": "link", "target": "example.com", "icon": None},
            "Navigation requires an allowed link scheme",
        ),
    ],
)
def test_navigation_resource_reports_safe_errors_in_validation_order(
    raw: dict[str, object], message: str
) -> None:
    with pytest.raises(ConfigurationInvalidError) as error:
        navigation([_FOLDER | raw], {"Example"})
    assert str(error.value) == message


def test_navigation_rejects_missing_common_fields_before_validating_values() -> None:
    raw = {"id": 1, "kind": "unsupported", "label": None}
    with pytest.raises(
        ConfigurationInvalidError, match=r"^Invalid configuration bundle$"
    ):
        navigation([raw], {"Example"})


@pytest.mark.parametrize(
    ("raw", "message"),
    [
        (
            {"common": {"invalid": 2, "wrong key": "private"}, "entities": {}},
            "Resource label is invalid",
        ),
        (
            {"common": {"invalid": "private"}, "entities": []},
            "Common translations use the ui. namespace",
        ),
        (
            {"common": {"ui.save": 2}, "entities": {}, "extra": "private"},
            "Invalid configuration bundle",
        ),
        (
            {"common": {}, "entities": {"Missing": None, "Example": 2}},
            "Translation references an unknown entity",
        ),
        (
            {
                "common": {},
                "entities": {
                    "Example": {"fields": {"missing": "Private"}, "singular": None}
                },
            },
            "Translation references an unknown field",
        ),
        (
            {"common": {}, "entities": {"Example": {"fields": {}, "singular": None}}},
            "Resource label is invalid",
        ),
        (
            {"common": {}, "entities": {"Example": {"singular": "Private"}}},
            "Invalid configuration bundle",
        ),
        (
            {
                "common": {},
                "entities": {"Example": {"fields": {}, "plural": ["private"]}},
            },
            "Resource label is invalid",
        ),
    ],
)
def test_translation_resource_reports_safe_errors_in_validation_order(
    raw: dict[str, object], message: str
) -> None:
    with pytest.raises(ConfigurationInvalidError) as error:
        translations({"en": raw}, {"Example": {"name"}})
    assert str(error.value) == message


def test_resource_defaults_and_omissions_share_the_canonical_digest() -> None:
    raw = _bundle() | {
        "navigation": [_FOLDER],
        "translations": {
            "en": {
                "common": {"ui.save": " Save "},
                "entities": {
                    "Example": {"fields": {"name": " Name "}, "plural": " Entries "}
                },
            }
        },
    }
    parsed = ConfigurationBundle.parse(raw)
    expected = raw | {
        "navigation": [
            {
                "id": "00000000-0000-0000-0000-000000000001",
                "kind": "folder",
                "label": "Records",
                "parentId": None,
                "icon": "folder",
                "color": "#71717a",
            }
        ],
        "translations": {
            "en": {
                "common": {"ui.save": "Save"},
                "entities": {
                    "Example": {"fields": {"name": "Name"}, "plural": "Entries"}
                },
            }
        },
    }
    assert parsed.digest == ConfigurationBundle.parse(expected).digest
    assert parsed.payload()["navigation"] == expected["navigation"]
    assert parsed.payload()["translations"] == expected["translations"]


def test_navigation_rejects_nested_or_missing_parents() -> None:
    with pytest.raises(ConfigurationInvalidError):
        navigation(
            [
                {
                    "id": str(uuid4()),
                    "kind": "object",
                    "objectKey": "Example",
                    "label": "Example",
                    "parentId": str(uuid4()),
                }
            ],
            {"Example"},
        )
    with pytest.raises(ConfigurationInvalidError):
        navigation(
            [
                {
                    "id": str(uuid4()),
                    "kind": "folder",
                    "label": "Nested",
                    "parentId": str(uuid4()),
                }
            ],
            set(),
        )


def test_navigation_projection_removes_denied_objects_and_empty_groups() -> None:
    group, item = str(uuid4()), str(uuid4())
    entries: list[dict[str, object]] = [
        {"id": group, "kind": "folder", "label": "Secret group", "parentId": None},
        {
            "id": item,
            "kind": "object",
            "label": "Secret entity",
            "parentId": group,
            "objectKey": "Secret",
        },
    ]
    assert project_navigation(entries, {}) == []
    projected = project_navigation(
        entries, {"Secret": {"objectKey": "Secret", "icon": "database"}}
    )
    assert [entry["id"] for entry in projected] == [group, item]
    assert projected[1]["icon"] == "database"


def test_installed_container_sections_become_ordered_root_separators() -> None:
    section, folder, leaf = (str(uuid4()) for _ in range(3))
    entries: list[dict[str, object]] = [
        {"id": folder, "kind": "folder", "label": "Records", "parentId": section},
        {"id": section, "kind": "section", "label": "Sales", "parentId": None},
        {
            "id": leaf,
            "kind": "object",
            "label": "A",
            "objectKey": "A",
            "parentId": folder,
        },
    ]
    with pytest.raises(ConfigurationInvalidError):
        navigation(entries, {"A"})
    menu = navigation(entries, {"A"}, installed=True)
    assert menu is not None
    assert [(item["id"], item["parentId"]) for item in menu] == [
        (section, None),
        (folder, None),
        (leaf, folder),
    ]
    assert navigation(menu, {"A"}) == menu
    assert [item["id"] for item in project_navigation(entries, {})] == [section]
    assert [item["id"] for item in project_navigation(entries, {"A": {}})] == [
        section,
        folder,
        leaf,
    ]
    for kind, parent in (("section", folder), ("folder", folder), ("link", section)):
        item = {
            "id": str(uuid4()),
            "kind": kind,
            "label": "Invalid",
            "parentId": parent,
        }
        if kind == "link":
            item["target"] = "/tasks"
        with pytest.raises(ConfigurationInvalidError):
            navigation([*menu, item], {"A"})


def test_translation_projection_cannot_expose_hidden_field_labels() -> None:
    raw: dict[str, object] = {
        "en": {
            "common": {"ui.save": "Save"},
            "entities": {
                "Example": {
                    "singular": "Example",
                    "fields": {"name": "Name", "secret": "Confidential salary"},
                },
                "Hidden": {"fields": {"name": "Hidden company"}},
            },
        }
    }
    visible: list[dict[str, object]] = [{"key": "Example", "fields": [{"key": "name"}]}]
    result = project_translations(raw, "ru", visible)
    assert result["locale"] == "en"
    assert "secret" not in str(result)
    assert "Confidential" not in str(result)
    assert "Hidden company" not in str(result)
    assert (
        nested_value(raw, "en", "entities", "Example", "fields", "secret")
        == CONFIDENTIAL_LABEL
    )


def test_translation_overrides_preserve_factory_interpolation_contract() -> None:
    common: dict[str, object] = {
        "ui.importColumnAction": "Choose {n}",
        "ui.save": "Keep",
    }
    source = _bundle() | {"translations": {"en": {"common": common, "entities": {}}}}
    ConfigurationBundle.parse(source)
    for wrong in ("Choose", "Choose {column}", "Choose {n"):
        common["ui.importColumnAction"] = wrong
        with pytest.raises(
            ConfigurationInvalidError, match=r"i18n/en/ui.importColumnAction"
        ):
            ConfigurationBundle.parse(source)
    common["ui.importColumnAction"] = "{n}"
    common["ui.save"] = "Keep {record}"
    with pytest.raises(ConfigurationInvalidError, match=r"i18n/en/ui.save"):
        ConfigurationBundle.parse(source)


def test_file_publication_recovers_commit_or_rollback_without_losing_manual_edits(
    tmp_path: Path,
) -> None:
    before = ConfigurationBundle.parse(_bundle())
    after = ConfigurationBundle.parse({**_bundle(), "navigation": []})
    store = FileSourceArchive(tmp_path)
    asyncio.run(store.recover(before))
    unrelated = tmp_path / "metadata/objects/Example/fields.json"
    unrelated.write_bytes(b"manual draft")
    nav = tmp_path / "metadata/navigation/main.json"
    asyncio.run(store.prepare(before, after))
    assert not nav.exists()
    asyncio.run(FileSourceArchive(tmp_path).recover(before))
    assert not nav.exists()
    assert asyncio.run(store.checkpoint()).digest == before.digest
    asyncio.run(store.prepare(before, after))
    asyncio.run(FileSourceArchive(tmp_path).recover(after))
    assert nav.read_bytes() == b"[]\n"
    assert asyncio.run(store.checkpoint()).digest == after.digest
    assert unrelated.read_bytes() == b"manual draft"
    nav.write_bytes(b"manual edits in the target resource")
    with pytest.raises(ConfigurationConflictError):
        asyncio.run(store.prepare(after, before))
    assert nav.read_bytes() == b"manual edits in the target resource"


def test_interrupted_committed_file_install_replays_without_clobbering_editor(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FileSourceArchive(tmp_path)
    before = ConfigurationBundle.parse(_bundle())
    after = ConfigurationBundle.parse(
        {
            **_bundle(),
            "navigation": [],
            "translations": {"en": {"common": {"ui.first": "One"}, "entities": {}}},
        }
    )
    asyncio.run(store.prepare(before, after))
    original_replace = Path.replace
    nav = tmp_path / "metadata/navigation/main.json"
    labels = tmp_path / "metadata/i18n/en/common.json"

    def interrupted(path: Path, dest: Path) -> Path:
        if dest == nav:
            raise PermissionError
        return original_replace(path, dest)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "replace", interrupted)
        with pytest.raises(PermissionError):
            asyncio.run(store.recover(after))
    assert json.loads(labels.read_bytes()) == {"first": "One"}
    assert asyncio.run(store.checkpoint()).digest == before.digest
    labels.write_bytes(b'{"ui.first":"Edited after database commit"}')
    asyncio.run(FileSourceArchive(tmp_path).recover(after))
    assert asyncio.run(store.checkpoint()).digest == after.digest
    assert json.loads(nav.read_bytes()) == []
    assert json.loads(labels.read_bytes()) == {
        "ui.first": "Edited after database commit"
    }
    assert not (tmp_path / ".publication.json").exists()


def test_only_dirty_checkpoint_and_editable_resources_are_replaced(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FileSourceArchive(tmp_path)
    before = ConfigurationBundle.parse(_bundle())
    after = ConfigurationBundle.parse(_bundle() | {"navigation": list[object]()})
    asyncio.run(store.recover(before))
    installed: list[str] = []
    original = Path.replace

    def track(path: Path, dest: Path) -> Path:
        installed.append(dest.relative_to(tmp_path).as_posix())
        return original(path, dest)

    monkeypatch.setattr(Path, "replace", track)
    asyncio.run(store.prepare(before, after))
    asyncio.run(store.recover(after))
    assert installed == [
        ".publication.json",
        "metadata/navigation/main.json",
        ".applied/navigation/main.json",
        ".applied.json",
    ]
    assert json.loads((tmp_path / ".applied.json").read_bytes()) == {
        "sourceDigest": after.digest,
        "formatVersion": after.payload()["formatVersion"],
    }
    assert asyncio.run(store.checkpoint()) == after


def test_checkpoint_exposes_old_model_until_pointer_replaced(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FileSourceArchive(tmp_path)
    before = ConfigurationBundle.parse(_bundle())
    after = ConfigurationBundle.parse(_bundle() | {"navigation": list[object]()})
    asyncio.run(store.prepare(before, after))
    original = Path.replace

    def interrupt(path: Path, dest: Path) -> Path:
        if dest == tmp_path / ".applied.json":
            raise PermissionError
        return original(path, dest)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "replace", interrupt)
        with pytest.raises(PermissionError):
            asyncio.run(store.recover(after))
    assert asyncio.run(store.checkpoint()) == before
    restarted = FileSourceArchive(tmp_path)
    asyncio.run(restarted.recover(after))
    assert asyncio.run(restarted.checkpoint()) == after


def test_file_reload_repairs_known_broken_json_and_rejects_unknown_file(
    tmp_path: Path,
) -> None:
    before = ConfigurationBundle.parse(_bundle())
    store = FileSourceArchive(tmp_path)
    with pytest.raises(ConfigurationUnavailableError):
        asyncio.run(FileSourceArchive(None).recover(before))
    asyncio.run(store.recover(before))
    path = tmp_path / "metadata/objects/Example/fields.json"
    original = path.read_bytes()
    path.write_bytes(b"{broken")
    recovered, messages = asyncio.run(store.read(before))
    assert recovered.digest == before.digest
    assert messages
    assert "objects/Example/fields.json" in messages[0]
    assert json.loads(path.read_bytes()) == json.loads(original)
    unknown = tmp_path / "metadata/objects/Example/draft.json"
    unknown.write_bytes(b"{broken")
    with pytest.raises(ConfigurationInvalidError, match=r"Example/draft.json"):
        asyncio.run(store.read(before))


def test_reload_repairs_structurally_invalid_known_resource_and_keeps_other_edits(
    tmp_path: Path,
) -> None:
    base = _bundle()
    base["navigation"] = list[object]()
    before = ConfigurationBundle.parse(base)
    store = FileSourceArchive(tmp_path)
    asyncio.run(store.recover(before))
    root = tmp_path / "metadata"
    menu = root / "navigation/main.json"
    menu.write_text('{"unexpected": true}')
    fields = root / "objects/Example/fields.json"
    updated = json.loads(fields.read_bytes()) | {"note": {"type": "short_text"}}
    fields.write_text(json.dumps(updated))
    recovered, diagnostics = asyncio.run(store.read(before))
    assert json.loads(menu.read_bytes()) == []
    assert json.loads(fields.read_bytes()) == updated
    assert any(field.key == "note" for field in recovered.definitions[0].fields)
    assert any("navigation/main.json" in item for item in diagnostics)


def test_file_reload_rechecks_manual_candidate_at_publication(tmp_path: Path) -> None:
    before = ConfigurationBundle.parse(_bundle())
    store = FileSourceArchive(tmp_path)
    asyncio.run(store.recover(before))
    nav = tmp_path / "metadata/navigation/main.json"
    nav.parent.mkdir()
    nav.write_bytes(b"[]")
    candidate, messages = asyncio.run(store.read(before))
    assert candidate.digest != before.digest
    assert not messages
    nav.unlink()
    with pytest.raises(ConfigurationConflictError):
        asyncio.run(store.prepare(before, candidate, manual=True))
    nav.write_bytes(b"[]")
    asyncio.run(store.prepare(before, candidate, manual=True))
    asyncio.run(store.recover(candidate))
    assert asyncio.run(store.checkpoint()).digest == candidate.digest


def _projection() -> dict[str, object]:
    values: dict[str, object] = {
        "type": "object",
        "properties": {"name": {"type": "string"}},
        "required": ["name"],
        "additionalProperties": False,
    }
    return {
        "administrator": False,
        "policyRevision": 1,
        "objects": [
            {
                "key": "Example",
                "persistence": "physical",
                "schemaRevision": "visible",
                "modelRevision": "a" * 64,
                "actions": {
                    "read": True,
                    "create": False,
                    "update": False,
                    "archive": False,
                    "restore": False,
                },
                "valuesSchemas": {"read": values, "create": values, "patch": values},
                "fields": [
                    {
                        "key": "name",
                        "sortable": True,
                        "filterOperators": ["eq", "in", "is_null"],
                        "valueSchema": {"type": "string"},
                    }
                ],
            }
        ],
    }


def _openapi() -> dict[str, object]:
    operation = {
        "parameters": [{"name": "object_key", "in": "path", "required": True}],
        "responses": {"200": {"description": "OK"}},
        "operationId": "query",
    }
    return {
        "openapi": "3.1.0",
        "info": {"title": "Example", "version": "1"},
        "components": {"schemas": {}},
        "paths": {
            "/api/records/{object_key}/query": {"post": operation},
            "/api/records/{object_key}": {"post": operation},
            "/api/admin/configuration/export": {"get": operation},
        },
    }


def test_openapi_uses_projected_fields_and_does_not_mutate_shared_base() -> None:
    base = _openapi()
    original = deepcopy(base)
    result = build_openapi(base, _projection(), "session")
    assert base == original
    paths = cast("dict[str, object]", result["paths"])
    assert "/api/records/Example/query" in paths
    assert "/api/records/Example" not in paths
    assert "/api/admin/configuration/export" not in paths
    assert not any("{object_key}" in path for path in paths)
    assert "secret" not in str(result)
    operation = cast(
        "dict[str, dict[str, object]]", paths["/api/records/Example/query"]
    )["post"]
    assert operation["parameters"] == []
    assert operation["security"] == [
        {"ApiKey": []},
        {"SessionCookie": [], "CsrfToken": []},
    ]


def test_openapi_relation_filters_use_record_references() -> None:
    projection = _projection()
    fields = cast(
        "list[dict[str, object]]",
        cast("list[dict[str, object]]", projection["objects"])[0]["fields"],
    )
    fields.extend(
        [
            {
                "key": "project",
                "type": "relation",
                "filterOperators": ["eq", "ne", "in", "not_in", "is_null"],
            },
            {
                "key": "items",
                "type": "relation_many",
                "filterOperators": ["has", "not_has", "is_null"],
            },
        ]
    )
    result = build_openapi(_openapi(), projection, "session")
    schemas = cast(
        "dict[str, object]", cast("dict[str, object]", result["components"])["schemas"]
    )
    query = cast("dict[str, object]", schemas["MpEntity_Example_Query"])
    filters = cast(
        "dict[str, object]", cast("dict[str, object]", query["properties"])["filters"]
    )
    alternatives = cast(
        "list[dict[str, object]]",
        cast(
            "dict[str, object]",
            cast("list[dict[str, object]]", filters["anyOf"])[1]["items"],
        )["oneOf"],
    )
    for field, operators in (
        ("project", ("eq", "ne", "in", "not_in")),
        ("items", ("has", "not_has")),
    ):
        for operator in operators:
            option = next(
                item
                for item in alternatives
                if cast("dict[str, object]", item["properties"])["field"]
                == {"const": field}
                and cast("dict[str, object]", item["properties"])["op"]
                == {"const": operator}
            )
            value = cast(
                "dict[str, object]",
                cast("dict[str, object]", option["properties"])["value"],
            )
            if operator in {"in", "not_in"}:
                assert value["type"] == "array"
                value = cast("dict[str, object]", value["items"])
            assert value["required"] == ["objectKey", "recordId"]


def test_openapi_projection_changes_when_visible_schema_changes() -> None:
    base, projection = _openapi(), _projection()
    before = build_openapi(base, projection, "session")
    cast("list[dict[str, object]]", projection["objects"])[0]["schemaRevision"] = (
        "changed"
    )
    after = build_openapi(base, projection, "session")
    assert before["x-mp-projection-revision"] != after["x-mp-projection-revision"]


def test_openapi_mutations_require_model_revision_and_respect_delete_permission() -> (
    None
):
    base, projection = _openapi(), _projection()
    paths = cast("dict[str, object]", base["paths"])
    operation = deepcopy(paths["/api/records/{object_key}"])
    paths["/api/records/{object_key}/{record_id}"] = {
        "patch": cast("dict[str, object]", operation)["post"]
    }
    paths["/api/records/{object_key}/{record_id}/delete"] = deepcopy(operation)
    entity = cast("list[dict[str, object]]", projection["objects"])[0]
    permissions = cast("dict[str, bool]", entity["actions"])
    permissions.update(create=True, update=True, delete=False)
    document = build_openapi(base, projection, "session")
    schemas = cast(
        "dict[str, object]",
        cast("dict[str, object]", document["components"])["schemas"],
    )
    for name in ("Create", "Patch"):
        schema = cast("dict[str, object]", schemas["MpEntity_Example_" + name])
        assert "modelRevision" in cast("list[str]", schema["required"])
        revision = cast(
            "dict[str, object]",
            cast("dict[str, object]", schema["properties"])["modelRevision"],
        )
        assert revision["type"] == "string"
        assert revision["const"] == "a" * 64
        assert revision["pattern"] == "^[a-f0-9]{64}$"
    effective_paths = cast("dict[str, object]", document["paths"])
    assert "/api/records/Example/{record_id}/delete" not in effective_paths
    permissions["delete"] = True
    assert "/api/records/Example/{record_id}/delete" in cast(
        "dict[str, object]", build_openapi(base, projection, "session")["paths"]
    )


def test_openapi_relation_discovery_redacts_targets_and_nonwritable_endpoints() -> None:
    projection = _projection()
    entity = cast("list[dict[str, object]]", projection["objects"])[0]
    cast("list[dict[str, object]]", entity["fields"])[0]["writable"] = False
    cast("dict[str, bool]", entity["actions"])["relate"] = True
    entity["relations"] = [
        {
            "key": "examples",
            "field": "name",
            "sourceObject": "Example",
            "direction": "reverse",
            "cardinality": "many",
            "relatedObjects": ["Example", "Hidden"],
        }
    ]
    relations = cast(
        "list[dict[str, object]]",
        build_openapi(_openapi(), projection, "session")["x-mp-relations"],
    )
    assert len(relations) == 1
    assert relations[0]["targetKeys"] == ["Example"]
    assert relations[0]["actions"] == {"link": False, "unlink": False}
    assert relations[0]["direction"] == "reverse"
    # Ownership endpoints can be assign-writable without ordinary relate access.
    cast("dict[str, bool]", entity["actions"])["relate"] = False
    cast("list[dict[str, object]]", entity["fields"])[0]["writable"] = True
    assigned = cast(
        "list[dict[str, object]]",
        build_openapi(_openapi(), projection, "session")["x-mp-relations"],
    )
    assert assigned[0]["actions"] == {"link": True, "unlink": True}
    assert build_openapi(_openapi(), projection, "session")["x-mp-event-types"] == {
        "Example": [
            "record.create",
            "record.read",
            "record.update",
            "record.delete",
            "record.purge",
            "record.restore",
            "record.calculate",
            "relation.link",
            "relation.unlink",
        ]
    }


def test_managed_object_menu_migration_and_publication_guards() -> None:
    source = _bundle()
    managed = cast("list[dict[str, object]]", source["entities"])[0]
    managed["serviceManaged"] = True
    current = ConfigurationBundle.parse(source)
    assert (
        prepare_candidate_bundle(current.payload(), current)[0].digest == current.digest
    )
    source["navigation"] = [
        {
            "id": str(uuid4()),
            "kind": "object",
            "label": "Example",
            "objectKey": "Example",
            "parentId": None,
        }
    ]
    assert (
        ConfigurationBundle.parse(source, installed=True).payload()["navigation"] == []
    )
    with pytest.raises(ConfigurationInvalidError, match="Navigation"):
        prepare_candidate_bundle(source, current)
    source["navigation"] = None
    for key, value in [("archived", True), ("serviceManaged", False)]:
        managed[key] = value
        with pytest.raises(ConfigurationInvalidError, match="managed"):
            prepare_candidate_bundle(source, current)
        del managed[key]
    with pytest.raises(ConfigurationInvalidError, match="managed"):
        lifecycle_bundle(
            current,
            LifecycleCommand(
                "Example", "field", "secret", "hard", current.digest, "secret"
            ),
        )


def test_task_list_template_can_change_on_a_managed_task() -> None:
    source = _bundle()
    entity = cast("list[dict[str, object]]", source["entities"])[0]
    entity.update(key="Task", serviceManaged=True)
    fields = cast("dict[str, object]", entity["fields"])
    placements: list[dict[str, object]] = []
    for index in range(13):
        key = f"custom{index}"
        fields[key] = {"type": "short_text"}
        placements.append(
            {
                "id": key,
                "kind": "field",
                "field": key,
                "x": 0,
                "y": index,
                "width": 12,
                "height": 1,
            }
        )
    current = ConfigurationBundle.parse(source)
    source["layouts"] = [
        {
            "formatVersion": 4,
            "entity": "Task",
            "kind": "detail",
            "main": {
                "id": "main",
                "kind": "group",
                "x": 0,
                "y": 0,
                "width": 12,
                "height": 1,
                "children": placements,
            },
            "tabs": [{"id": "first", "widgets": []}],
            "startTab": "first",
            "taskListTemplates": {"inbox": placements},
        }
    ]
    updated, _ = prepare_candidate_bundle(source, current)
    assert updated.digest != current.digest
    restored, _ = prepare_candidate_bundle(current.payload(), updated)
    assert restored.digest == current.digest


def test_service_calendar_fields_are_editable_and_mapping_is_protected() -> None:
    source = _bundle()
    entity = cast("list[dict[str, object]]", source["entities"])[0]
    entity["serviceManaged"] = True
    fields = cast("dict[str, object]", entity["fields"])
    fields.update(start={"type": "datetime"}, end={"type": "datetime"})
    calendar: dict[str, object] = {
        "enabled": True,
        "startField": "start",
        "endField": "end",
    }
    entity["ui"] = {"recordViews": {"calendar": calendar}}
    current = ConfigurationBundle.parse(source)
    calendar["cardFields"] = ["secret"]
    updated, _ = prepare_candidate_bundle(source, current)
    assert updated.digest != current.digest
    calendar["startField"], calendar["endField"] = "end", "start"
    with pytest.raises(ConfigurationInvalidError, match="managed"):
        prepare_candidate_bundle(source, current)


def test_managed_field_creation_is_scoped_to_declared_additions() -> None:
    source = _bundle()
    entity = cast("list[dict[str, object]]", source["entities"])[0]
    entity["serviceManaged"] = True
    current = ConfigurationBundle.parse(source)
    fields = cast("dict[str, object]", entity["fields"])
    fields["approvalState"] = {"type": "short_text", "hidden": True}
    with pytest.raises(ConfigurationInvalidError, match="managed"):
        prepare_candidate_bundle(source, current)
    prepare_candidate_bundle(
        source, current, added_fields=frozenset({("Example", "approvalState")})
    )
    fields["another"] = {"type": "short_text"}
    with pytest.raises(ConfigurationInvalidError, match="managed"):
        prepare_candidate_bundle(
            source, current, added_fields=frozenset({("Example", "approvalState")})
        )


def test_formatted_card_resources_roundtrip_above_legacy_byte_budget(
    tmp_path: Path,
) -> None:
    relative = Path("objects/Example/layouts/detail.json")
    data = {"entity": "Example", "kind": "detail", "layout": ["x" * 150] * 11000}
    raw = encode_resource(relative, data)
    assert len(raw) > 1024 * 1024
    path = tmp_path / relative
    write_bytes(path, raw)
    loaded = read_bytes(path, resource=relative)
    assert loaded is not None
    assert parse_source(loaded, limit=resource_limit(relative)) == data


def test_warm_scoped_menu_save_skips_conversion_and_keeps_cas(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    store = FileSourceArchive(tmp_path)
    before = ConfigurationBundle.parse(_bundle())
    candidate = ConfigurationBundle.parse(_bundle() | {"navigation": list[object]()})
    asyncio.run(store.recover(before))
    path = Path("navigation/main.json")
    target = tmp_path / "metadata" / path
    target.parent.mkdir(exist_ok=True)
    target.write_text("[{}]")

    def unexpected(*_: object) -> object:
        pytest.fail("Scoped publication converted unrelated resources")

    with monkeypatch.context() as patch:
        patch.setattr(store, "_overrides", unexpected)
        patch.setattr("mp_crm.resources.source_archive.resource_files", unexpected)
        patch.setattr(ConfigurationBundle, "payload", unexpected)
        with pytest.raises(ConfigurationConflictError):
            asyncio.run(store.prepare(before, candidate, dirty={path: (None, [])}))
        target.unlink()
        asyncio.run(store.prepare(before, candidate, dirty={path: (None, [])}))
        asyncio.run(store.recover(candidate))
    assert asyncio.run(store.checkpoint()) == candidate
