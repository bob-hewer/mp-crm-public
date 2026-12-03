"""Every shipped locale satisfies the same interpolation contract as disk overrides."""

import json
from importlib.metadata import distribution
from pathlib import Path
from typing import cast

from mp_crm.core.configuration.translation_parameters import TranslationParameters
from mp_crm.records.definitions import read_object_resources


def test_factory_ui_messages_are_valid_overrides_in_every_locale() -> None:
    root = Path(str(distribution("mp-crm-server").locate_file("mp_crm/_system_i18n")))
    parameters = TranslationParameters()
    english = {
        path.relative_to(root / "en"): set(json.loads(path.read_bytes()))
        for path in (root / "en").rglob("*.json")
    }
    for directory in root.iterdir():
        if not directory.is_dir() or not any(directory.rglob("*.json")):
            continue
        for relative, expected in english.items():
            document = json.loads((directory / relative).read_bytes())
            assert set(document) == expected
            if relative.parts[0] != "objects":
                for key, text in document.items():
                    parameters.validate(directory.name, f"ui.{key}", text)


def test_factory_enum_wording_is_resolved_to_the_existing_portable_labels() -> None:
    root = (
        Path(__file__).resolve().parents[2] / "resources/server/metadata/system/objects"
    )
    expected = {
        "Task": {
            "taskOutcome": ["Open", "Completed", "Cancelled"],
            "workflowStatus": ["Form", "Approval", "Completed", "Cancelled"],
            "priority": ["Low", "Normal", "High", "Urgent"],
        },
        "ResourceSection": {"kind": ["Place", "Person", "Equipment"]},
    }
    for object_key, fields in expected.items():
        path = root / object_key
        authored = json.loads((path / "fields.json").read_bytes())
        expanded = read_object_resources(path)
        definitions = cast(
            "dict[str, dict[str, dict[str, list[dict[str, object]]]]]",
            expanded["fields"],
        )
        for field_key, canonical in fields.items():
            options = authored[field_key]["config"]["options"]
            assert all(
                "labelKey" in option and "label" not in option for option in options
            )
            resolved = definitions[field_key]["config"]["options"]
            assert [option["label"] for option in resolved] == canonical
            assert all("labelKey" not in option for option in resolved)
