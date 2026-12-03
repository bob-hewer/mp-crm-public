"""Shared mini-table columns belong to the related object's layout resource."""

from __future__ import annotations

from typing import TYPE_CHECKING, cast

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.presentation.display_paths import LayoutDisplayPaths, display_target
from mp_crm.presentation.parsing import (
    NODE_KEY,
    OBJECT_KEY,
    array,
    integer,
    mapping,
    text,
)
from mp_crm.records.errors import fail_definition
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.relations.graph import RelationGraph

MAX_MINI_TABLE_COLUMNS = 100
MAX_MINI_TABLE_PRESETS = 100

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from mp_crm.presentation.layouts import LayoutDocument
    from mp_crm.records.models import ObjectDefinition


def validate_columns(
    raw: object,
    definition: ObjectDefinition,
    *,
    named: bool = False,
    paths: LayoutDisplayPaths | None = None,
) -> None:
    value = mapping(
        raw,
        {"columns", "widths", "name"} if named else {"columns", "widths"},
        "mini table columns",
    )
    if named:
        text(value.get("name"), "mini table preset name", maximum=120)
    known = {
        field.key
        for field in readable_fields(definition)
        if not field.archived and field.type != "rich_text"
    }
    keys = array(value.get("columns"), "mini table columns", 100)

    def known_column(key: object) -> bool:
        if isinstance(key, str) and "." in key:
            display_target(definition, key, paths.graph if paths else None)
            return True
        return isinstance(key, str) and key in known

    if any(not known_column(key) for key in keys) or len(
        set(cast("list[str]", keys))
    ) != len(keys):
        fail_definition("Mini table columns must be active readable field keys")
    widths = value.get("widths", {})
    if not is_string_object(widths) or len(widths) > MAX_MINI_TABLE_COLUMNS:
        fail_definition("Invalid mini table widths")
    for key, width in widths.items():
        if not known_column(key):
            fail_definition("Unknown mini table column width")
        integer(width, "mini table column width", 60, 1600)


def validate_mini_table_catalog(
    value: dict[str, object],
    definition: ObjectDefinition,
    paths: LayoutDisplayPaths | None = None,
) -> None:
    if "miniTableDefaults" in value:
        defaults = mapping(
            value["miniTableDefaults"], {"standard", "full"}, "mini table defaults"
        )
        for raw in defaults.values():
            validate_columns(raw, definition, paths=paths)
    if "miniTablePresets" in value:
        raw = value["miniTablePresets"]
        if not is_string_object(raw) or len(raw) > MAX_MINI_TABLE_PRESETS:
            fail_definition("Invalid mini table preset catalog")
        for key, preset in raw.items():
            if not NODE_KEY.fullmatch(key):
                fail_definition("Invalid mini table preset ID")
            validate_columns(preset, definition, named=True, paths=paths)


def validate_mini_table_widget(widget: dict[str, object]) -> None:
    if "miniTable" not in widget:
        return
    if widget.get("kind") != "relation":
        fail_definition("Mini table settings require a relation widget")
    value = mapping(widget["miniTable"], {"display", "presets"}, "mini table widget")
    if value.get("display", "table") not in ("table", "list", "tags"):
        fail_definition("Invalid mini table display")
    presets = value.get("presets", {})
    if not is_string_object(presets) or len(presets) > MAX_MINI_TABLE_PRESETS:
        fail_definition("Invalid mini table preset references")
    for target, key in presets.items():
        if not OBJECT_KEY.fullmatch(target):
            fail_definition("Invalid mini table target object")
        if not isinstance(key, str) or not NODE_KEY.fullmatch(key):
            fail_definition("Invalid mini table preset reference")


def project_mini_tables(
    value: dict[str, object], visible: Callable[[str], bool]
) -> None:
    def project(config: dict[str, object]) -> None:
        config["columns"] = [
            key for key in cast("list[str]", config["columns"]) if visible(key)
        ]
        if "widths" in config:
            config["widths"] = {
                key: width
                for key, width in cast("dict[str, object]", config["widths"]).items()
                if visible(key)
            }

    for name in ("miniTableDefaults", "miniTablePresets"):
        for config in cast(
            "dict[str, dict[str, object]]", value.get(name, {})
        ).values():
            project(config)


def validate_mini_table_references(
    documents: Sequence[LayoutDocument], definitions: Sequence[ObjectDefinition]
) -> None:
    """The complete candidate bundle prevents deletion of a referenced preset."""
    graph: RelationGraph | None = None
    catalogs = {
        document.entity: cast(
            "dict[str, object]", document.payload().get("miniTablePresets", {})
        )
        for document in documents
        if document.kind == "detail"
    }
    for document in documents:
        value = document.payload()
        variants = [value]
        if "fullLayout" in value:
            variants.append(cast("dict[str, object]", value["fullLayout"]))
        for variant in variants:
            for section in cast("list[dict[str, object]]", variant.get("tabs", [])):
                for widget in cast(
                    "list[dict[str, object]]", section.get("widgets", [])
                ):
                    mini = cast("dict[str, object]", widget.get("miniTable", {}))
                    references = cast("dict[str, str]", mini.get("presets", {}))
                    if not references:
                        continue
                    graph = graph or RelationGraph(definitions)
                    relation = graph.endpoint(document.entity, str(widget["field"]))
                    targets = (
                        {target.key for target in relation.targets}
                        if relation.source.key == document.entity
                        and relation.spec.source_field == widget["field"]
                        else {relation.source.key}
                    )
                    if any(
                        target not in targets or key not in catalogs.get(target, {})
                        for target, key in references.items()
                    ):
                        fail_definition(
                            "A mini table references an unavailable preset; "
                            "update its widgets before removing the preset"
                        )
