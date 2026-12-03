"""Check editable wording against the same factory messages that the client renders."""

from __future__ import annotations

import json
import re
from functools import cache
from importlib.metadata import distribution
from pathlib import Path

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts.value_shapes import is_string_object

_PARAMETER = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")
_EXPRESSION_EXAMPLE = re.compile(r"\{\{\s*[^{}\s][^{}]*?\s*\}\}")


def _parameters(text: str, owner: str) -> frozenset[str]:
    # Workflow help displays literal double-braced syntax with a localized example.
    text, example_count = _EXPRESSION_EXAMPLE.subn("", text)
    literal = _PARAMETER.sub("", text)
    delimiters = {token for token in ("{{", "}}") if token in literal}
    for token in delimiters:
        literal = literal.replace(token, "")
    if "{" in literal or "}" in literal:
        message = f"{owner}: malformed interpolation parameter"
        raise ConfigurationInvalidError(message)
    parameters = {match[1] for match in _PARAMETER.finditer(text)}
    if example_count:
        parameters.add("{{…}}")
    return frozenset(parameters | delimiters)


@cache
def _factory() -> dict[str, tuple[Path, frozenset[str]]]:
    directory = distribution("mp-crm-server").locate_file("mp_crm/_system_i18n/en")
    root = Path(str(directory)).resolve(strict=True)
    found: dict[str, tuple[Path, frozenset[str]]] = {}
    for path in sorted(root.rglob("*.json")):
        document: object = json.loads(path.read_bytes())
        if not is_string_object(document):
            raise ConfigurationInvalidError
        entries = document
        if path.parent.name == "objects":
            fields = document.get("fields")
            if not is_string_object(fields):
                raise ConfigurationInvalidError
            prefix = f"objects/{path.stem}/"
            entries = {prefix + prop: document[prop] for prop in ("singular", "plural")}
            entries.update(
                {prefix + "fields/" + key: text for key, text in fields.items()}
            )
        else:
            entries = {"ui." + key: text for key, text in document.items()}
        for key, text in entries.items():
            if key in found or not isinstance(text, str):
                raise ConfigurationInvalidError
            found[key] = (path.relative_to(root), _parameters(text, key))
    return found


def translation_area(key: str) -> Path:
    entry = _factory().get(key)
    return entry[0] if entry else Path("common.json")


@cache
def factory_message(language: str, key: str) -> str | None:
    """Resolve a bundled UI message for a client without the application bundle."""
    relative = translation_area(f"ui.{key}")
    path = distribution("mp-crm-server").locate_file(
        f"mp_crm/_system_i18n/{language}/{relative.as_posix()}"
    )
    try:
        document: object = json.loads(Path(str(path)).read_bytes())
    except FileNotFoundError:
        return None
    if is_string_object(document) and isinstance(message := document.get(key), str):
        return message
    return None


def ui_message(locale: str, key: str, overrides: dict[str, object]) -> str:
    if isinstance(message := overrides.get(f"ui.{key}"), str):
        return message
    language = "ru" if locale.startswith("ru") else "en"
    text = factory_message(language, key)
    if text is None:
        message = f"Missing factory UI message: {language}/{key}"
        raise RuntimeError(message)
    return text


@cache
def translation_areas() -> frozenset[Path]:
    return frozenset(
        area for key, (area, _) in _factory().items() if key.startswith("ui.")
    )


class TranslationParameters:
    def __init__(self) -> None:
        self._custom: dict[str, frozenset[str]] = {}

    def validate(self, locale: str, key: str, text: str) -> None:
        owner = f"i18n/{locale}/{key}"
        actual = _parameters(text, owner)
        entry = _factory().get(key)
        expected = entry[1] if entry else self._custom.setdefault(key, actual)
        if actual != expected:
            names = ", ".join(sorted(expected)) or "(none)"
            message = f"{owner}: expected interpolation parameters {names}"
            raise ConfigurationInvalidError(message)
