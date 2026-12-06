"""Validate navigation and translations without reading or mutating storage."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Annotated, Literal, cast
from urllib.parse import unquote, urlsplit
from uuid import UUID

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    TypeAdapter,
    ValidationError,
    ValidationInfo,
    ValidatorFunctionWrapHandler,
    WrapValidator,
    field_validator,
)

from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.configuration.json_source import object_value
from mp_crm.core.configuration.translation_parameters import TranslationParameters
from mp_crm.core.contracts.value_shapes import is_string_object

CONTROL_CHARACTER_MAX = 32


MAX_NAVIGATION = 200
MAX_LOCALES = 16
MAX_LABEL = 120
MAX_TARGET_LENGTH = 2048
MAX_URL_DECODING_PASSES = 3
MAX_TRANSLATION_LENGTH = 2000
_LOCALE = re.compile(r"[a-z]{2,3}(?:-[A-Z]{2})?")
_KEY = re.compile(r"[A-Za-z][A-Za-z0-9_.-]{0,119}")
_ICON = re.compile(r"[A-Za-z0-9_-]{1,80}")
_COLOR = re.compile(r"#[0-9a-fA-F]{6}")


def label(value: object, maximum: int = MAX_LABEL) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        error_message = "Resource label is invalid"
        raise ConfigurationInvalidError(error_message)
    if any(ord(char) < CONTROL_CHARACTER_MAX for char in value):
        error_message = "Resource label contains control characters"
        raise ConfigurationInvalidError(error_message)
    return value.strip()


def _identifier(value: object) -> str:
    if not isinstance(value, str):
        error_message = "Navigation identifier must be a UUID"
        raise ConfigurationInvalidError(error_message)
    try:
        return str(UUID(value))
    except ValueError:
        error_message = "Navigation identifier must be a UUID"
        raise ConfigurationInvalidError(error_message) from None


def _check_decoded_target(value: str) -> None:
    decoded = value
    for _ in range(MAX_URL_DECODING_PASSES):
        if any(ord(char) <= CONTROL_CHARACTER_MAX or char == "\\" for char in decoded):
            error_message = "Navigation target contains unsafe characters"
            raise ConfigurationInvalidError(error_message)
        if decoded.startswith("//"):
            error_message = "Protocol-relative navigation is not supported"
            raise ConfigurationInvalidError(error_message)
        next_value = unquote(decoded)
        if next_value == decoded:
            break
        decoded = next_value


def safe_target(value: object) -> str:
    if not isinstance(value, str) or not value or len(value) > MAX_TARGET_LENGTH:
        error_message = "Navigation target is invalid"
        raise ConfigurationInvalidError(error_message)
    _check_decoded_target(value)
    try:
        parts = urlsplit(value)
        if value.startswith("/"):
            return value
        if parts.scheme.lower() in {"http", "https"}:
            if (
                not parts.hostname
                or parts.username is not None
                or parts.password is not None
            ):
                error_message = "Navigation URL is invalid"
                raise ConfigurationInvalidError(error_message)
            _ = parts.port
            return value
        if parts.scheme.lower() in {"mailto", "tel"} and parts.path:
            return value
    except ValueError:
        pass
    error_message = "Navigation requires an allowed link scheme"
    raise ConfigurationInvalidError(error_message)


class _ResourceObject(BaseModel):
    model_config = ConfigDict(strict=True, extra="forbid", hide_input_in_errors=True)

    @classmethod
    def input_keys(cls, *, required_only: bool = False) -> set[str]:
        return {
            field.alias or name
            for name, field in cls.model_fields.items()
            if not required_only or field.is_required()
        }


def _navigation_kind(
    value: object, handler: ValidatorFunctionWrapHandler
) -> _NavigationKind:
    try:
        return cast("_NavigationKind", handler(value))
    except ValidationError:
        message = "Unknown navigation kind"
        raise ConfigurationInvalidError(message) from None


def _folder_icon(value: object) -> str:
    if not isinstance(value, str) or not _ICON.fullmatch(value):
        message = "Folder icon is invalid"
        raise ConfigurationInvalidError(message)
    return value


def _folder_color(value: object) -> str:
    if not isinstance(value, str) or not _COLOR.fullmatch(value):
        message = "Folder color is invalid"
        raise ConfigurationInvalidError(message)
    return value.lower()


type _NavigationKind = Literal["folder", "section", "object", "link"]
type _NavigationIdentifier = Annotated[str, BeforeValidator(_identifier)]
type _Label = Annotated[str, BeforeValidator(label)]


class _NavigationHeader(_ResourceObject):
    id: _NavigationIdentifier
    kind: Annotated[_NavigationKind, WrapValidator(_navigation_kind)]
    label: _Label
    parent_id: _NavigationIdentifier | None = Field(alias="parentId")


class _FolderNavigation(_ResourceObject):
    icon: Annotated[str, BeforeValidator(_folder_icon)] = "folder"
    color: Annotated[str, BeforeValidator(_folder_color)] = "#71717a"


class _SectionNavigation(_ResourceObject):
    pass


class _ObjectNavigation(_ResourceObject):
    object_key: str = Field(alias="objectKey")

    @field_validator("object_key")
    @classmethod
    def _check_object(cls, value: str, info: ValidationInfo) -> str:
        # Resolve the reference before reporting any disallowed appearance fields.
        if value not in cast("set[str]", info.context):
            message = "Navigation references an unknown entity"
            raise ConfigurationInvalidError(message)
        return value


class _LinkNavigation(_ResourceObject):
    target: Annotated[str, BeforeValidator(safe_target)]


_NAVIGATION_VARIANTS: dict[_NavigationKind, type[_ResourceObject]] = {
    "folder": _FolderNavigation,
    "section": _SectionNavigation,
    "object": _ObjectNavigation,
    "link": _LinkNavigation,
}
_NAVIGATION_HEADER_KEYS = _NavigationHeader.input_keys()
_NAVIGATION_KEYS = _NAVIGATION_HEADER_KEYS.union(
    *(model.input_keys() for model in _NAVIGATION_VARIANTS.values())
)
_NAVIGATION_ARRAY = TypeAdapter(
    Annotated[list[object], Field(max_length=MAX_NAVIGATION)],
    config=ConfigDict(strict=True),
)


def _navigation_details(
    kind: _NavigationKind, raw: dict[str, object], entity_keys: set[str]
) -> _ResourceObject:
    # Conflicting references have their own diagnostic, ahead of variant field errors.
    if kind in {"folder", "section"} and ("objectKey" in raw or "target" in raw):
        message = "Navigation groups cannot reference objects or links"
        raise ConfigurationInvalidError(message)
    if kind == "object" and "target" in raw:
        message = "Navigation references an unknown entity"
        raise ConfigurationInvalidError(message)
    if kind == "link" and "objectKey" in raw:
        raise ConfigurationInvalidError
    try:
        return _NAVIGATION_VARIANTS[kind].model_validate(raw, context=entity_keys)
    except ValidationError as error:
        # Only known navigation keys reach the variant, and the remaining extra keys
        # are folder appearance. Never expose a Pydantic error or its input values.
        invalid_fields = {issue["loc"] for issue in error.errors(include_input=False)}
        if ("objectKey",) in invalid_fields:
            message = "Navigation references an unknown entity"
        elif ("target",) in invalid_fields:
            message = "Navigation target is invalid"
        else:
            message = "Only folders support icon and color"
        raise ConfigurationInvalidError(message) from None


def _navigation_entry(
    raw: object, entity_keys: set[str]
) -> tuple[str, dict[str, object]]:
    item = object_value(
        raw, _NAVIGATION_KEYS, _NavigationHeader.input_keys(required_only=True)
    )
    try:
        header = _NavigationHeader.model_validate(
            {name: item[name] for name in item.keys() & _NAVIGATION_HEADER_KEYS}
        )
    except ValidationError:
        raise ConfigurationInvalidError from None
    details = _navigation_details(
        header.kind,
        {name: item[name] for name in item.keys() - _NAVIGATION_HEADER_KEYS},
        entity_keys,
    )
    return header.id, header.model_dump(by_alias=True) | details.model_dump(
        by_alias=True
    )


def flatten_legacy_sections(
    entries: list[dict[str, object]],
) -> list[dict[str, object]]:
    """Materialize the old display order when reading a stored container section."""
    sections = {item["id"] for item in entries if item["kind"] == "section"}
    children: dict[object, list[dict[str, object]]] = {}
    for item in entries:
        if item["parentId"] in sections and item["kind"] != "section":
            children.setdefault(item["parentId"], []).append(item)
    if not children:
        return entries
    result: list[dict[str, object]] = []
    for item in entries:
        if item["parentId"] in children and item["kind"] != "section":
            continue
        result.append(item)
        result.extend(
            child | {"parentId": None} for child in children.get(item["id"], ())
        )
    return result


def navigation(
    value: object, entity_keys: set[str], *, installed: bool = False
) -> list[dict[str, object]] | None:
    if value is None:
        return None
    try:
        entries = _NAVIGATION_ARRAY.validate_python(value)
    except ValidationError:
        message = "Navigation must be a bounded array or null"
        raise ConfigurationInvalidError(message) from None
    result: list[dict[str, object]] = []
    ids: set[str] = set()
    for raw in entries:
        identity, parsed = _navigation_entry(raw, entity_keys)
        if identity in ids:
            message = "Duplicate navigation identifier"
            raise ConfigurationInvalidError(message)
        ids.add(identity)
        result.append(parsed)
    if installed:
        result = flatten_legacy_sections(result)
    folders = {item["id"] for item in result if item["kind"] == "folder"}
    for item in result:
        parent = item["parentId"]
        if parent is not None and (
            item["kind"] in {"folder", "section"} or parent not in folders
        ):
            message = "Only objects and links can be placed inside a navigation folder"
            raise ConfigurationInvalidError(message)
    return result


def _translation_key(value: str) -> str:
    if not _KEY.fullmatch(value):
        message = "Invalid translation key"
        raise ConfigurationInvalidError(message)
    return value


def _translation_text(value: object) -> str:
    return label(value, MAX_TRANSLATION_LENGTH)


def _translation_entries(value: object) -> dict[str, object]:
    if not is_string_object(value):
        message = "Translation entries must be an object"
        raise ConfigurationInvalidError(message)
    return value


type _TranslationEntries = Annotated[
    dict[
        Annotated[str, BeforeValidator(_translation_key)],
        Annotated[str, BeforeValidator(_translation_text)],
    ],
    BeforeValidator(_translation_entries),
]


@dataclass(frozen=True, slots=True)
class _TranslationContext:
    locale: str
    fields: dict[str, set[str]]
    parameters: TranslationParameters

    def check_common(self, common: dict[str, str]) -> None:
        if any(not key.startswith("ui.") for key in common):
            message = "Common translations use the ui. namespace"
            raise ConfigurationInvalidError(message)
        for key, text in common.items():
            self.parameters.validate(self.locale, key, text)

    def check_fields(self, key: str, names: dict[str, str]) -> None:
        if not set(names) <= self.fields[key]:
            message = "Translation references an unknown field"
            raise ConfigurationInvalidError(message)
        for field, text in names.items():
            self.parameters.validate(self.locale, f"objects/{key}/fields/{field}", text)


@dataclass(frozen=True, slots=True)
class _ObjectTranslationContext:
    translation: _TranslationContext
    key: str


class _ObjectTranslations(_ResourceObject):
    fields: _TranslationEntries
    # Defaults represent omission. A supplied null still goes through label validation.
    singular: Annotated[str | None, BeforeValidator(label)] = None
    plural: Annotated[str | None, BeforeValidator(label)] = None

    @field_validator("fields")
    @classmethod
    def _check_fields(
        cls, value: dict[str, str], info: ValidationInfo
    ) -> dict[str, str]:
        context = cast("_ObjectTranslationContext", info.context)
        context.translation.check_fields(context.key, value)
        return value


class _LocaleTranslations(_ResourceObject):
    common: _TranslationEntries
    entities: dict[str, _ObjectTranslations]

    @field_validator("common")
    @classmethod
    def _check_common(
        cls, value: dict[str, str], info: ValidationInfo
    ) -> dict[str, str]:
        cast("_TranslationContext", info.context).check_common(value)
        return value

    @field_validator("entities", mode="wrap")
    @classmethod
    def _parse_entities(
        cls, value: object, handler: ValidatorFunctionWrapHandler, info: ValidationInfo
    ) -> dict[str, _ObjectTranslations]:
        parsed = _entity_labels(value, cast("_TranslationContext", info.context))
        return cast("dict[str, _ObjectTranslations]", handler(parsed))


_LOCALE_MAP = TypeAdapter(
    Annotated[dict[str, object], Field(max_length=MAX_LOCALES)],
    config=ConfigDict(strict=True),
)


def _parse_translations[Resource: _ResourceObject](
    model: type[Resource], value: object, context: object
) -> Resource:
    # Required and extra keys take precedence over errors in their field values.
    item = object_value(value, model.input_keys(), model.input_keys(required_only=True))
    try:
        return model.model_validate(item, context=context)
    except ValidationError:
        raise ConfigurationInvalidError from None


def translations(value: object, fields: dict[str, set[str]]) -> dict[str, object]:
    try:
        locales = _LOCALE_MAP.validate_python(value)
    except ValidationError:
        message = "Translations must contain a bounded locale map"
        raise ConfigurationInvalidError(message) from None
    result: dict[str, object] = {}
    parameters = TranslationParameters()
    for locale, raw in locales.items():
        if not _LOCALE.fullmatch(locale):
            message = "Invalid locale identifier"
            raise ConfigurationInvalidError(message)
        data = _parse_translations(
            _LocaleTranslations, raw, _TranslationContext(locale, fields, parameters)
        )
        result[locale] = data.model_dump(exclude_unset=True)
    return result


def _entity_labels(
    value: object, context: _TranslationContext
) -> dict[str, _ObjectTranslations]:
    if not is_string_object(value):
        raise ConfigurationInvalidError
    entities: dict[str, _ObjectTranslations] = {}
    for key, raw in value.items():
        if key not in context.fields:
            message = "Translation references an unknown entity"
            raise ConfigurationInvalidError(message)
        entity = _parse_translations(
            _ObjectTranslations, raw, _ObjectTranslationContext(context, key)
        )
        for name, text in (("singular", entity.singular), ("plural", entity.plural)):
            if text is not None:
                context.parameters.validate(
                    context.locale, f"objects/{key}/{name}", text
                )
        entities[key] = entity
    return entities
