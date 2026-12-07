"""Validation for the supported metadata authoring subset."""

import json
import re
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

from mp_crm.calculations.specs import DERIVED_TYPES, calculation_spec
from mp_crm.core.configuration.translation_parameters import factory_message
from mp_crm.core.contracts.value_shapes import (
    is_object_array,
    is_string_object,
    is_text,
)
from mp_crm.fields.catalogue import ALL_TYPES, GENERATED_TYPES, TEXT_TYPES
from mp_crm.fields.configuration import normalize_config
from mp_crm.options.models import Catalog
from mp_crm.options.rule_conditions import validate_option_rules
from mp_crm.options.sources import resolve_source
from mp_crm.presentation.coloring import validate_coloring
from mp_crm.presentation.entity_ui import parse_ui
from mp_crm.records.codec import decode
from mp_crm.records.errors import ValueValidationError, fail_definition
from mp_crm.records.field_catalogue import (
    is_envelope_source,
    readable_fields,
    validate_envelope_source,
)
from mp_crm.records.field_rules import parse_field_rules, validate_field_rules
from mp_crm.records.index_definitions import parse_indexes
from mp_crm.records.models import FieldDefinition, ObjectDefinition
from mp_crm.records.task_context import crm_task_context_type
from mp_crm.relations.definitions import parse_access, parse_relations

FORMAT_VERSION = 2
_OBJECT_KEY = re.compile(r"^[A-Z][A-Za-z0-9]{0,62}$")
_FIELD_KEY = re.compile(r"^[a-z][A-Za-z0-9]{0,62}$")
_SUPPORTED = ALL_TYPES | DERIVED_TYPES
_OBJECT_PROPERTIES = {
    "metadataProtection",
    "formatVersion",
    "key",
    "titleField",
    "persistence",
    "fields",
    "indexes",
    "relations",
    "access",
    "ui",
    "archived",
    "deleted",
    "feedEnabled",
    "serviceManaged",
}
_FIELD_PROPERTIES = {
    "metadataProtection",
    "type",
    "required",
    "defaultValue",
    "storage",
    "source",
    "editability",
    "config",
    "archived",
    "deleted",
    "formula",
    "api",
    "query",
    "presentation",
    "showInFeed",
    "workflowService",
    "hidden",
    "rules",
}

_API_PROPERTIES = frozenset({"read", "write"})
_QUERY_PROPERTIES = frozenset({"filter", "sort", "search"})
_PRESENTATION_PROPERTIES = frozenset(
    {
        "create",
        "detail",
        "compact",
        "list",
        "layoutEditor",
        "copyable",
        "inlineEditable",
    }
)
_FILTERABLE_TYPES = (
    frozenset(
        {
            "relation",
            "relation_many",
            "lookup",
            "rollup",
            "expression",
            "short_text",
            "long_text",
            "integer",
            "decimal",
            "currency",
            "boolean",
            "date",
            "datetime",
            "duration",
            "enum",
            "multi_enum",
            "url",
            "email",
            "phone",
            "multi_email",
            "multi_phone",
        }
    )
    | GENERATED_TYPES
)
_SORTABLE_TYPES = (
    frozenset(
        {
            "lookup",
            "rollup",
            "expression",
            "short_text",
            "long_text",
            "integer",
            "decimal",
            "currency",
            "boolean",
            "date",
            "datetime",
            "duration",
            "enum",
            "url",
            "email",
            "phone",
        }
    )
    | GENERATED_TYPES
)
_SEARCHABLE_TYPES = TEXT_TYPES


def parse_definition(
    raw: object, *, option_catalogs: tuple[Catalog, ...] = ()
) -> ObjectDefinition:
    """Parse one physical, editable object definition."""
    if not is_string_object(raw):
        fail_definition("Object definition must be a JSON object")
    document = dict(raw)
    document.setdefault("persistence", "physical")
    _validate_shape(document)
    _validate_deleted(document)
    key, title, fields = _parse_document(document, option_catalogs)
    snapshot = json.dumps(
        document, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )
    persistence = str(document["persistence"])
    indexes = parse_indexes(document.get("indexes", []), tuple(fields))
    relations = parse_relations(document.get("relations", {}), key)
    owner, group = parse_access(document.get("access", {}), tuple(fields))
    definition = ObjectDefinition(
        uuid4(),
        key,
        title,
        tuple(fields),
        snapshot,
        persistence,
        indexes,
        relations,
        owner,
        group,
        bool(document.get("archived", False)),
        service_managed=bool(document.get("serviceManaged", False)),
        feed_enabled=bool(document.get("feedEnabled", False)),
    )
    ui = parse_ui(document.get("ui"), readable_fields(definition))
    if ui.tasks_enabled and not crm_task_context_type(key, persistence):
        fail_definition("Tasks can be enabled on physical CRM objects")
    for coloring in (
        ui.table_coloring,
        ui.kanban.coloring if ui.kanban else None,
        ui.calendar.coloring if ui.calendar else None,
    ):
        validate_coloring(coloring, definition)
    validate_field_rules(definition)
    validate_option_rules(definition)
    return definition


def _validate_shape(document: dict[str, object]) -> None:
    unsupported = set(document) - _OBJECT_PROPERTIES
    if unsupported:
        fail_definition(
            f"Unsupported object properties: {', '.join(sorted(unsupported))}"
        )
    if document.get("formatVersion") != FORMAT_VERSION or document.get(
        "persistence"
    ) not in ("physical", "system"):
        fail_definition(
            "Only formatVersion 2 with physical/system persistence is supported"
        )
    if not isinstance(document.get("archived", False), bool):
        fail_definition("Object archived must be boolean")
    if not isinstance(document.get("serviceManaged", False), bool):
        fail_definition("serviceManaged must be boolean")
    if not isinstance(document.get("feedEnabled", False), bool):
        fail_definition("feedEnabled must be boolean")


def _parse_document(
    document: dict[str, object],
    option_catalogs: tuple[Catalog, ...],
) -> tuple[str, str, list[FieldDefinition]]:
    key, title, raw_fields = (
        document.get("key"),
        document.get("titleField"),
        document.get("fields"),
    )
    if not is_text(key) or not _OBJECT_KEY.fullmatch(key):
        fail_definition("Object key must be PascalCase")
    if not isinstance(title, str) or not _FIELD_KEY.fullmatch(title):
        fail_definition("titleField must be a valid field key")
    if not is_string_object(raw_fields) or not raw_fields:
        fail_definition("fields must be a non-empty object")
    fields = [
        _parse_field(field_key, value, option_catalogs, str(key))
        for field_key, value in raw_fields.items()
        if not is_envelope_source(field_key, value)
    ]
    for field_key, value in raw_fields.items():
        if is_envelope_source(field_key, value):
            validate_envelope_source(field_key, value)
    for field in fields:
        _validate_image_field(field, raw_fields[field.key])
    if not any(
        field.key == title
        and not field.archived
        and not field.virtual
        and field.type in {"short_text", "long_text", "email", "phone"}
        for field in fields
    ):
        fail_definition("titleField must name a scalar text field")
    return key, title, fields


def _field_document(key: str, raw: object) -> dict[str, object]:
    if not is_text(key) or not _FIELD_KEY.fullmatch(key):
        fail_definition("Field keys must match the named-schema convention")
    if key in {"id", "recordId", "version", "createdAt", "updatedAt", "deletedAt"}:
        fail_definition("Record envelope keys cannot be declared as ordinary fields")
    if not is_string_object(raw):
        fail_definition(f"Field '{key}' must be an object")
    field = raw
    for setting in ("showInFeed", "hidden"):
        if not isinstance(field.get(setting, False), bool):
            fail_definition(f"{setting} must be boolean")
    if "workflowService" in field:
        service = field["workflowService"]
        if (
            not is_string_object(service)
            or set(service) - {"publishExternal"}
            or not isinstance(service.get("publishExternal", False), bool)
        ):
            fail_definition(
                "workflowService must define a boolean publishExternal flag"
            )
        if not field.get("hidden") or field.get("type") in {
            "relation",
            "relation_many",
            "lookup",
            "rollup",
        }:
            fail_definition("Workflow service fields must be hidden scalar fields")
    _validate_deleted(field)
    unsupported = set(field) - _FIELD_PROPERTIES
    if unsupported:
        fail_definition(
            f"Unsupported properties for '{key}': {', '.join(sorted(unsupported))}"
        )
    return field


def _field_modes(
    key: str, field_type: str, field: dict[str, object]
) -> tuple[bool, str, bool, str]:
    required = field.get("required", False)
    relational = field_type in {"relation", "relation_many"}
    storage = "relation" if relational else "column"
    actual_storage = field.get("storage", storage)
    allowed_storage = {"relation"} if relational else {"column", "virtual"}
    if (
        not isinstance(actual_storage, str)
        or actual_storage not in allowed_storage
        or field.get("source", "user") != "user"
    ):
        fail_definition(f"Field '{key}' has an incompatible storage/source")
    if relational and "defaultValue" in field:
        fail_definition("Relation endpoints do not support default values")
    editability = field.get("editability", "editable")
    if editability not in (
        "editable",
        "read_only",
        "api_only",
        "read_only_after_create",
    ):
        fail_definition(f"Unsupported editability for '{key}'")
    if not isinstance(required, bool):
        fail_definition(f"required for '{key}' must be boolean")
    archived = field.get("archived", False)
    if not isinstance(archived, bool):
        fail_definition(f"archived for '{key}' must be boolean")
    if relational and editability == "api_only":
        fail_definition("Relation endpoints do not support api_only editability")
    return required, str(editability), archived, actual_storage


def _parse_field(  # noqa: C901 - metadata flags and type contracts share validation
    key: str, raw: object, option_catalogs: tuple[Catalog, ...], object_key: str
) -> FieldDefinition:
    field = _field_document(key, raw)
    field_type = field.get("type")
    if not isinstance(field_type, str) or field_type not in _SUPPORTED:
        fail_definition(f"Unsupported field type for '{key}': {field_type!r}")
    required, editability, archived, actual_storage = _field_modes(
        key, field_type, field
    )
    relational = field_type in {"relation", "relation_many"}
    raw_config = field.get("config", {})
    if not is_string_object(raw_config):
        fail_definition("Field config must be an object")
    calculation = calculation_spec(field_type, field.get("formula"), raw_config)
    computed = calculation is not None and calculation.enabled
    generated = field_type in GENERATED_TYPES
    if generated and (required or "defaultValue" in field or calculation is not None):
        fail_definition(
            "Generated fields must be optional and without defaults or formulas"
        )
    if actual_storage == "virtual" and field_type == "expression":
        fail_definition("Expression fields require stored column storage")
    if actual_storage == "virtual" and not computed:
        fail_definition("Only enabled calculations can use virtual storage")
    if computed and (required or "defaultValue" in field):
        fail_definition("Computed fields must be optional and without defaults")
    config = (
        dict(raw_config)
        if field_type in DERIVED_TYPES | {"expression"}
        else normalize_config(field_type, raw_config, option_catalogs=option_catalogs)
    )
    api = _boolean_settings(
        field.get("api"),
        name="api",
        allowed=_API_PROPERTIES,
        defaults={"read": True, "write": True},
    )
    query = _boolean_settings(
        field.get("query"),
        name="query",
        allowed=_QUERY_PROPERTIES,
        defaults={
            "filter": field_type in _FILTERABLE_TYPES,
            "sort": field_type in _SORTABLE_TYPES,
            "search": field_type in _SEARCHABLE_TYPES,
        },
    )
    presentation = _boolean_settings(
        field.get("presentation"),
        name="presentation",
        allowed=_PRESENTATION_PROPERTIES,
        defaults=dict.fromkeys(_PRESENTATION_PROPERTIES, True),
    )
    supported_query = {
        "filter": field_type in _FILTERABLE_TYPES,
        "sort": field_type in _SORTABLE_TYPES,
        "search": field_type in _SEARCHABLE_TYPES,
    }
    for capability, enabled in query.items():
        if enabled and not supported_query[capability]:
            fail_definition(
                f"Field '{key}' type '{field_type}' does not support query.{capability}"
            )
    service = field.get("workflowService")
    result = FieldDefinition(
        uuid4(),
        key,
        field_type,
        required,
        "defaultValue" in field,
        field.get("defaultValue"),
        "read_only" if generated or field_type == "expression" else editability,
        config,
        archived,
        str(actual_storage),
        calculation,
        api_read=api["read"],
        api_write=api["write"] and not generated and field_type != "expression",
        query_filter=query["filter"],
        query_sort=query["sort"],
        query_search=query["search"],
        presentation_create=presentation["create"],
        presentation_detail=presentation["detail"],
        presentation_compact=presentation["compact"],
        presentation_list=presentation["list"] and field_type != "rich_text",
        presentation_layout_editor=presentation["layoutEditor"],
        copyable=presentation["copyable"],
        inline_editable=presentation["inlineEditable"]
        and not generated
        and field_type != "expression",
        show_in_feed=bool(field.get("showInFeed", False)),
        rules=parse_field_rules(field["rules"]) if "rules" in field else {},
        hidden=bool(field.get("hidden", False)),
        service_external=bool(service.get("publishExternal", False))
        if is_string_object(service)
        else None,
        option_source=(
            resolve_source(
                config
                if config.get("optionSource", {}) == {"kind": "local"}
                or "optionSource" not in config
                else raw_config,
                option_catalogs,
                local_identity=f"{object_key}.{key}",
            )
            if field_type in {"enum", "multi_enum"}
            or "options" in config
            or "optionSource" in config
            else None
        ),
    )
    if field_type == "boolean" and config.get("nullable") is False and not computed:
        result = replace(
            result,
            required=True,
            has_default=True,
            default=field.get("defaultValue", False),
        )
    if result.has_default and not relational:
        try:
            decode(result, result.default)
        except ValueValidationError:
            fail_definition(
                f"Default for field '{key}' violates its type or constraints"
            )
    return result


def _boolean_settings(
    value: object,
    *,
    name: str,
    allowed: frozenset[str],
    defaults: dict[str, bool],
) -> dict[str, bool]:
    if value is None:
        return dict(defaults)
    if not is_string_object(value) or set(value) - allowed:
        fail_definition(f"Field {name} settings are invalid")
    result = dict(defaults)
    for key, setting in value.items():
        if not isinstance(setting, bool):
            fail_definition(f"Field {name}.{key} must be boolean")
        result[key] = setting
    return result


def load_definitions(source_directory: Path) -> list[ObjectDefinition]:
    """Load an explicit metadata directory before a schema mutation."""
    if not source_directory.is_dir():
        fail_definition(f"Metadata directory does not exist: {source_directory}")
    definitions = [_load_file(path) for path in sorted(source_directory.glob("*.json"))]
    if (source_directory / "objects").is_dir():
        definitions.extend(
            parse_definition(item) for item in read_factory_objects(source_directory)
        )
    if not definitions:
        fail_definition("Metadata directory contains no JSON definitions")
    if len({definition.key for definition in definitions}) != len(definitions):
        fail_definition("Metadata directory contains duplicate object keys")
    return definitions


def _load_file(path: Path) -> ObjectDefinition:
    try:
        return parse_definition(json.loads(path.read_text(encoding="utf-8")))
    except json.JSONDecodeError as error:
        fail_definition(f"Invalid JSON in {path.name}: {error.msg}")


def read_factory_objects(root: Path) -> list[dict[str, object]]:
    documents = [
        read_object_resources(directory)
        for directory in sorted((root / "objects").iterdir())
        if directory.is_dir()
    ]
    if not documents:
        fail_definition(f"No object definitions in {root / 'objects'}")
    return documents


def read_object_resources(directory: Path) -> dict[str, object]:
    """Assemble one factory object before its normal typed validation."""

    def read(name: str) -> object:
        path = directory / f"{name}.json"
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError) as error:
            fail_definition(f"Cannot read metadata resource {path}: {error}")

    document = read("definition")
    if not is_string_object(document) or document.get("key") != directory.name:
        fail_definition(f"Invalid object identity in {directory / 'definition.json'}")
    for name in ("fields", "relations", "indexes"):
        if name in document:
            fail_definition(f"Duplicate metadata owner for {directory.name}.{name}")
        if name == "fields" or (directory / f"{name}.json").exists():
            document[name] = read(name)
    _factory_option_labels(document["fields"])
    return document


def _factory_option_labels(fields: object) -> None:
    if not is_string_object(fields):
        return
    for field in fields.values():
        config = field.get("config") if is_string_object(field) else None
        options = config.get("options") if is_string_object(config) else None
        if not is_object_array(options):
            continue
        for option in options:
            if not is_string_object(option) or "labelKey" not in option:
                continue
            key = option.pop("labelKey")
            label = factory_message("en", key) if isinstance(key, str) else None
            if label is None or "label" in option:
                fail_definition("Invalid factory option label key")
            # Keep the canonical portable option text and its existing identity.
            option["label"] = label


def _validate_deleted(value: dict[str, object]) -> None:
    deleted = value.get("deleted", False)
    if not isinstance(deleted, bool) or (deleted and not value.get("archived", False)):
        fail_definition("Deleted metadata must be archived")


def _validate_image_field(field: FieldDefinition, raw: object) -> None:
    if field.type != "image":
        return
    if field.config.get("mode") not in {"avatar", "cover", "none"}:
        fail_definition("Image mode must be avatar, cover or none")
    if field.key != "recordImage" or field.required or field.virtual or field.computed:
        fail_definition("Image is a service field named recordImage")
    if field.archived != (field.config.get("mode") == "none"):
        fail_definition("Image archive state must match its display mode")
    raw_field = raw
    if is_string_object(raw_field) and raw_field.get("deleted"):
        fail_definition("The service image cannot be deleted")
