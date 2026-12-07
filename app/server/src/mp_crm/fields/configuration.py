"""Validate and normalize metadata settings, never query or change application data."""

from __future__ import annotations

import re
from copy import deepcopy
from decimal import Decimal, InvalidOperation
from typing import TYPE_CHECKING, cast
from uuid import UUID

import phonenumbers

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.catalogue import (
    ARRAY_TYPES,
    BIGINT_MAX,
    BIGINT_MIN,
    DURATION_MAX_SECONDS,
    GENERATED_TYPES,
    MAX_ARRAY_ITEMS,
    MAX_ENUM_OPTIONS,
    MAX_LENGTH_CONFIG,
    MAX_PRECISION,
    NUMERIC_FRACTION_DIGITS,
    NUMERIC_INTEGER_DIGITS,
    PHONE_FORMATS,
    SHORT_TEXT_LIMIT,
)
from mp_crm.fields.generated import normalize_generated_config
from mp_crm.options.rules import normalize_option_rules
from mp_crm.options.sources import normalize_source, resolve_source
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from mp_crm.options.models import Catalog

_OPTION_KEY = re.compile(r"[a-z][a-z0-9_]{0,62}")
_COLOR = re.compile(r"#[0-9a-fA-F]{6}")
_CURRENCY = re.compile(r"[A-Z]{3}")
_FORMAT = re.compile(r"[a-z][a-z0-9_]{0,31}")
_DEFAULT_COLOR = "#607d8b"
_OPTION_LABEL_LIMIT = 120
_OPTION_DESCRIPTION_LIMIT = 1000
_OPTION_ORDER_LIMIT = 1_000_000
_TEXT_KEYS = frozenset({"minLength", "maxLength"})
_ARRAY_KEYS = frozenset({"minItems", "maxItems"})
_NUMERIC_KEYS = frozenset({"min", "max", "precision", "format"})
_OPTION_KEYS = frozenset(
    {"options", "allowCustomOptions", "optionSource", "optionRules"}
)
_PHONE_KEYS = frozenset({"defaultCountry", "displayFormat"})
_CONTACT_CONFIG = {
    "email": _TEXT_KEYS,
    "multi_email": _TEXT_KEYS | _ARRAY_KEYS,
    "phone": _TEXT_KEYS | _PHONE_KEYS,
    "multi_phone": _TEXT_KEYS | _ARRAY_KEYS | _PHONE_KEYS,
}


def _integer(value: object, name: str, low: int, high: int) -> int:
    if (
        isinstance(value, bool)
        or not isinstance(value, int)
        or not low <= value <= high
    ):
        fail_definition(f"{name} must be an integer in the supported range")
    return value


def _decimal(value: object, name: str) -> str:
    # Integers are exact JSON input; binary floating-point bounds are not accepted.
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        fail_definition(f"{name} must be an exact decimal string or integer")
    try:
        result = Decimal(value)
    except InvalidOperation:
        fail_definition(f"{name} must be an exact decimal")
    if not result.is_finite():
        fail_definition(f"{name} must be finite")
    exponent = result.as_tuple().exponent
    if isinstance(exponent, int) and (
        max(result.adjusted() + 1, 0) > NUMERIC_INTEGER_DIGITS
        or max(-exponent, 0) > NUMERIC_FRACTION_DIGITS
    ):
        fail_definition(f"{name} exceeds PostgreSQL numeric capacity")
    return str(result)


def _bounds(config: dict[str, object], low_key: str, high_key: str, limit: int) -> None:
    for key in (low_key, high_key):
        if key in config:
            config[key] = _integer(config[key], key, 0, limit)
    low, high = config.get(low_key), config.get(high_key)
    if isinstance(low, int) and isinstance(high, int) and low > high:
        fail_definition(f"{low_key} cannot exceed {high_key}")


def _numeric(kind: str, config: dict[str, object]) -> None:
    integral = kind in {"integer", "duration"}
    low = 0 if kind == "duration" else BIGINT_MIN
    high = DURATION_MAX_SECONDS if kind == "duration" else BIGINT_MAX
    for key in ("min", "max"):
        if key in config:
            config[key] = (
                _integer(config[key], key, low, high)
                if integral
                else _decimal(config[key], key)
            )
    minimum, maximum = config.get("min"), config.get("max")
    if (minimum is not None and maximum is not None) and (
        Decimal(str(minimum)) > Decimal(str(maximum))
    ):
        fail_definition("min cannot exceed max")
    if "precision" in config:
        config["precision"] = _integer(
            config["precision"], "precision", 0, MAX_PRECISION
        )
    if "format" in config:
        value = config["format"]
        if not isinstance(value, str) or not _FORMAT.fullmatch(value):
            fail_definition("format must be a stable presentation identifier")
    if "currency" in config:
        value = config["currency"]
        if not isinstance(value, str) or not _CURRENCY.fullmatch(value):
            fail_definition("currency must be a three-letter uppercase code")


def _option(raw: object) -> dict[str, object]:
    if isinstance(raw, str):
        raw = {"key": raw, "label": raw}
    if not is_string_object(raw) or set(raw) - {
        "id",
        "key",
        "label",
        "color",
        "order",
        "active",
        "icon",
        "description",
    }:
        fail_definition("Enum option requires key, label and optional color")
    option = raw
    key, label, color = (
        option.get("key"),
        option.get("label"),
        option.get("color", _DEFAULT_COLOR),
    )
    if not isinstance(key, str) or not _OPTION_KEY.fullmatch(key):
        fail_definition("Enum option key must be a stable identifier")
    if (
        not isinstance(label, str)
        or not label.strip()
        or len(label) > _OPTION_LABEL_LIMIT
    ):
        fail_definition("Enum option label must contain 1 to 120 characters")
    if not isinstance(color, str) or not _COLOR.fullmatch(color):
        fail_definition("Enum option color must be a six-digit hex color")
    result: dict[str, object] = {
        "key": key,
        "label": label.strip(),
        "color": color.lower(),
    }
    result.update(_option_identity(option))
    result.update(_option_presentation(option))
    return result


def _option_identity(option: dict[str, object]) -> dict[str, object]:
    result: dict[str, object] = {}
    if "id" in option:
        try:
            result["id"] = str(UUID(str(option["id"])))
        except ValueError:
            fail_definition("Option id must be a UUID")
    if "order" in option:
        result["order"] = _integer(
            option["order"], "order", -_OPTION_ORDER_LIMIT, _OPTION_ORDER_LIMIT
        )
    if "active" in option:
        if not isinstance(option["active"], bool):
            fail_definition("Option active must be boolean")
        result["active"] = option["active"]
    return result


def _option_presentation(option: dict[str, object]) -> dict[str, object]:
    result: dict[str, object] = {}
    if "icon" in option:
        icon = option["icon"]
        if not isinstance(icon, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,62}", icon):
            fail_definition("Option icon must be a Tabler icon identifier")
        result["icon"] = icon
    if "description" in option:
        description = option["description"]
        if (
            not isinstance(description, str)
            or len(description) > _OPTION_DESCRIPTION_LIMIT
        ):
            fail_definition("Option description must contain at most 1000 characters")
        result["description"] = description
    return result


def _options(config: dict[str, object], *, allow_empty: bool) -> None:
    raw = config.get("options")
    if (
        not is_object_array(raw)
        or not (0 if allow_empty else 1) <= len(raw) <= MAX_ENUM_OPTIONS
    ):
        fail_definition("Enum requires a bounded non-empty options array")
    options = [_option(item) for item in raw]
    if len({option["key"] for option in options}) != len(options):
        fail_definition("Enum option keys must be unique")
    identities = [option["id"] for option in options if "id" in option]
    if len(set(identities)) != len(identities):
        fail_definition("Enum option identities must be unique")
    config["options"] = options


def _enum(config: dict[str, object], *, shared: bool = False) -> None:
    _options(config, allow_empty=shared)
    custom = config.get("allowCustomOptions", False)
    if not isinstance(custom, bool):
        fail_definition("allowCustomOptions must be boolean")
    if shared and custom:
        fail_definition(
            "Shared catalog items are authored through their configuration owner"
        )
    config["allowCustomOptions"] = custom


def _allowed_configuration(kind: str) -> frozenset[str]:
    allowed: frozenset[str] = _CONTACT_CONFIG.get(kind, frozenset[str]())
    if kind in {"short_text", "long_text", "url"}:
        allowed = (
            _TEXT_KEYS
            | {"optionSource", "options"}
            | ({"preserveEmpty"} if kind == "long_text" else frozenset[str]())
        )
    elif kind in {"integer", "decimal", "currency"}:
        allowed = _NUMERIC_KEYS | (
            frozenset({"currency"}) if kind == "currency" else frozenset[str]()
        )
    elif kind in {"date", "datetime"}:
        allowed = frozenset({"displayFormat", "relativeDisplay"})
    elif kind == "duration":
        allowed = frozenset({"min", "max"})
    elif kind == "boolean":
        allowed = frozenset({"displayMode", "nullable"})
    elif kind in {"enum", "multi_enum"}:
        allowed = _OPTION_KEYS | (
            _ARRAY_KEYS if kind == "multi_enum" else frozenset[str]()
        )
    elif kind == "image":
        allowed = frozenset({"mode"})
    elif kind in ARRAY_TYPES and kind not in _CONTACT_CONFIG:
        allowed = _ARRAY_KEYS | (
            {"optionSource", "options"} if kind == "string_array" else set[str]()
        )
    elif kind in {"relation", "relation_many"}:
        allowed = frozenset({"allowCreate", "filters"})
    return allowed


def _pipeline_role(kind: str, config: dict[str, object]) -> None:
    if "pipelinePolicyRevision" in config:
        revision = config["pipelinePolicyRevision"]
        if (
            kind != "enum"
            or config.get("pipelineRole") != "status"
            or not isinstance(revision, str)
            or re.fullmatch(r"[a-f0-9]{64}", revision) is None
        ):
            fail_definition("Invalid pipeline policy revision")
    if "pipelineRole" not in config:
        return
    roles = {
        "enum": "status",
        "short_text": "model",
        "datetime": "enteredAt",
        "duration": "duration",
    }
    if kind not in roles or config["pipelineRole"] != roles[kind]:
        fail_definition("Invalid pipeline field role")


def _configure_options(
    config: dict[str, object], option_catalogs: tuple[Catalog, ...]
) -> bool:
    shared = False
    if "optionSource" in config:
        source = normalize_source(config["optionSource"])
        config["optionSource"] = source
        shared = source["kind"] == "catalog"
        if shared:
            if "options" in config:
                fail_definition("Shared catalog source cannot duplicate local options")
            resolved = resolve_source(config, option_catalogs, local_identity="local")
            config["options"] = [item.payload() for item in resolved.items]
    if "optionRules" in config:
        config["optionRules"] = normalize_option_rules(config["optionRules"])
    return shared


def normalize_config(  # noqa: C901 - closed scalar configuration dispatch
    kind: str, raw: object, *, option_catalogs: tuple[Catalog, ...] = ()
) -> dict[str, object]:
    if not is_string_object(raw):
        fail_definition("Field config must be a JSON object")
    if kind in GENERATED_TYPES:
        return normalize_generated_config(kind, raw)
    config = deepcopy(raw)
    allowed = _allowed_configuration(kind) | {"pipelineRole", "pipelinePolicyRevision"}
    if set(config) - allowed:
        fail_definition(f"Unsupported config for field type '{kind}'")
    _pipeline_role(kind, config)
    shared = _configure_options(config, option_catalogs)
    if kind in {"short_text", "long_text", "url"}:
        limit = SHORT_TEXT_LIMIT if kind == "short_text" else MAX_LENGTH_CONFIG
        _bounds(config, "minLength", "maxLength", limit)
        if "preserveEmpty" in config and not isinstance(config["preserveEmpty"], bool):
            fail_definition("preserveEmpty must be boolean")
    if kind in {"integer", "decimal", "currency", "duration"}:
        _numeric(kind, config)
    if kind in {"enum", "multi_enum"}:
        _enum(config, shared=shared)
    elif "options" in config:
        _options(config, allow_empty=True)
    _presentation_config(kind, config)
    _contact_config(kind, config)
    if kind in ARRAY_TYPES:
        _bounds(config, "minItems", "maxItems", MAX_ARRAY_ITEMS)
    if kind in {"relation", "relation_many"}:
        _relation_config(config)
    return config


def _contact_config(kind: str, config: dict[str, object]) -> None:
    if kind in _CONTACT_CONFIG:
        _bounds(config, "minLength", "maxLength", MAX_LENGTH_CONFIG)
    if kind not in {"phone", "multi_phone"}:
        return
    country = config.get("defaultCountry")
    if country is not None and (
        not isinstance(country, str) or country not in phonenumbers.SUPPORTED_REGIONS
    ):
        fail_definition("defaultCountry must be a supported ISO country code")
    display_format = config.get("displayFormat", "national")
    if not isinstance(display_format, str) or display_format not in PHONE_FORMATS:
        fail_definition("Unsupported phone displayFormat")


def _relation_config(config: dict[str, object]) -> None:
    if "allowCreate" in config and not isinstance(config["allowCreate"], bool):
        fail_definition("allowCreate must be boolean")
    if "filters" in config and not is_string_object(config["filters"]):
        fail_definition("Relation filters must map target object keys to filter lists")


def _boolean_config(config: dict[str, object]) -> None:
    mode = config.get("displayMode", "select")
    if mode not in ("select", "checkbox", "switch"):
        fail_definition("Boolean displayMode must be select, checkbox or switch")
    nullable = config.get("nullable", True)
    if not isinstance(nullable, bool):
        fail_definition("Boolean nullable must be boolean")
    config.update(displayMode=mode, nullable=nullable if mode == "select" else False)


def option_keys(config: dict[str, object]) -> tuple[str, ...]:
    return tuple(
        str(item["key"]) for item in cast("list[dict[str, object]]", config["options"])
    )


_MAX_DATE_FORMAT_LENGTH = 80


def _presentation_config(kind: str, config: dict[str, object]) -> None:
    if kind == "boolean":
        _boolean_config(config)
        return
    if kind not in {"date", "datetime"}:
        return
    if "relativeDisplay" in config and not isinstance(config["relativeDisplay"], bool):
        fail_definition("relativeDisplay must be boolean")
    if "displayFormat" not in config:
        return
    value = config["displayFormat"]
    if not isinstance(value, str) or not 1 <= len(value) <= _MAX_DATE_FORMAT_LENGTH:
        fail_definition("displayFormat must be a date pattern up to 80 characters")
    tokens = re.findall(r"yyyy|mmmm|mmm|mm|dd|HH", value)
    literals = re.sub(r"yyyy|mmmm|mmm|mm|dd|HH", "", value)
    if any(character not in " .,:/-" for character in literals):
        fail_definition("Unsupported date format token")
    date_tokens = tokens[: tokens.index("HH")] if "HH" in tokens else tokens
    if sorted(date_tokens) not in (
        ["dd", "mm", "yyyy"],
        ["dd", "mmm", "yyyy"],
        ["dd", "mmmm", "yyyy"],
    ):
        fail_definition("Date format requires one day, month and year")
    if kind == "date" and "HH" in tokens:
        fail_definition("Date format cannot include time")
    if kind == "datetime" and tokens[len(date_tokens) :] != ["HH", "mm"]:
        fail_definition("Datetime format requires HH:mm after the date")
