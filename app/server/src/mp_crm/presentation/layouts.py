"""Named layout documents and ACL projection; no persistence or HTTP logic."""

from __future__ import annotations

import hashlib
import json
import re
from copy import deepcopy
from dataclasses import dataclass
from typing import TYPE_CHECKING, cast

from mp_crm.presentation.analytics import validate_analytics
from mp_crm.presentation.card_layouts import (
    CARD_LAYOUT_FORMAT_VERSION,
    MAX_CARD_PLACEMENTS,
    MAX_CARD_SECTIONS,
    STANDARD_CARD_UNITS,
    VARIANT_KEYS,
    project_card_rows,
    validate_card_structure,
)
from mp_crm.presentation.coloring import (
    coloring_payload,
    parse_coloring,
    validate_coloring,
)
from mp_crm.presentation.display_paths import (
    LayoutDisplayPaths,
    display_key,
    display_target,
    path_visible,
    project_widget_paths,
    relation_targets,
)
from mp_crm.presentation.mini_tables import (
    project_mini_tables,
    validate_mini_table_catalog,
    validate_mini_table_widget,
)
from mp_crm.presentation.parsing import (
    NODE_KEY,
    array,
    field_key,
    integer,
    mapping,
    text,
    unique_node_key,
)
from mp_crm.presentation.shared_section_fields import synchronize_card_fields
from mp_crm.records.errors import fail_definition
from mp_crm.records.field_catalogue import readable_fields

if TYPE_CHECKING:
    from collections.abc import Callable

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.records.models import ObjectDefinition

KINDS = frozenset(
    {"create", "detail", "compact", "mobile_create", "mobile_detail", "list", "kanban"}
)
MOBILE_KINDS = frozenset({"mobile_create", "mobile_detail"})
CARD_KINDS = frozenset({"create", "detail", "compact"})
FLAT_KINDS = MOBILE_KINDS | {"kanban"}
AUDIT_FIELDS = ("$createdAt", "$createdBy", "$updatedAt", "$updatedBy")


@dataclass(frozen=True, slots=True)
class LayoutDocument:
    entity: str
    kind: str
    source: str

    def payload(self) -> dict[str, object]:
        return cast("dict[str, object]", json.loads(self.source))


MAX_LAYOUT_NODES = 2000
MAX_LAYOUT_FIELDS = 500
MAX_LAYOUT_BYTES = 131072
# Bound the merged pair of formerly independent v5 variants.
MAX_CARD_LAYOUT_BYTES = 4 * 1024 * 1024
MAX_CARD_LAYOUT_NODES = 2 * (MAX_LAYOUT_NODES + MAX_LAYOUT_FIELDS + 1)
LEGACY_LAYOUT_FORMAT_VERSION = 2
LAYOUT_FORMAT_VERSION = 3
WIDGET_LAYOUT_FORMAT_VERSION = 4
MAX_TABLE_COLUMNS = 100
GRID_COLUMNS = 12
MAX_GROUP_DEPTH = 8
HALF_WIDGET_UNIT = 0.5


def widget_units(raw: object, label: str, minimum: float, maximum: float) -> float:
    """Half-unit placement coordinates; historical integer sizes remain readable."""
    if (
        isinstance(raw, bool)
        or not isinstance(raw, (int, float))
        or not minimum <= raw <= maximum
        or raw * 2 != int(raw * 2)
    ):
        fail_definition(f"Invalid {label}")
    return float(raw)


class _LayoutValidator:
    """Validate one document's structure and cross-node uniqueness together."""

    def __init__(
        self,
        definition: ObjectDefinition,
        kind: str,
        *,
        snapshot: bool = False,
        card_capacity: int = 4,
        paths: LayoutDisplayPaths | None = None,
    ) -> None:
        self.definition = definition
        self.kind = kind
        self.snapshot = snapshot
        self.node_keys: set[str] = set()
        self.used_fields: set[str] = set()
        self.all_fields: set[str] = set()
        self.card_capacity = card_capacity
        self.paths = paths
        self.card_rows = False
        self.full_validator: _LayoutValidator | None = None

    def node(self, raw_key: object) -> None:
        key = text(raw_key, "layout node key", maximum=63)
        if not NODE_KEY.fullmatch(key) or key in self.node_keys:
            fail_definition("Layout node keys must be valid and unique")
        self.node_keys.add(key)
        node_limit = MAX_CARD_LAYOUT_NODES if self.card_rows else MAX_LAYOUT_NODES
        if len(self.node_keys) > node_limit:
            fail_definition("Layout exceeds the node budget")

    def fields(self, raw_fields: object) -> None:
        for raw_field in array(raw_fields, "layout fields", MAX_LAYOUT_FIELDS):
            key = (
                str(raw_field)
                if raw_field in AUDIT_FIELDS and self.kind in CARD_KINDS | MOBILE_KINDS
                else display_key(raw_field)
            )
            if "." in key:
                display_target(
                    self.definition, key, self.paths.graph if self.paths else None
                )
            source = next(
                (item for item in readable_fields(self.definition) if item.key == key),
                None,
            )
            if (
                not self.snapshot
                and "." not in key
                and key not in AUDIT_FIELDS
                and (source is None or source.archived)
            ) or key in self.used_fields:
                fail_definition("Layout fields must be active, known and unique")
            self.used_fields.add(key)
            self.all_fields.add(key)
        if len(self.used_fields) > (
            MAX_CARD_PLACEMENTS if self.card_rows else MAX_LAYOUT_FIELDS
        ):
            fail_definition("Layout contains too many fields")

    def sidebar(self, value: dict[str, object]) -> None:
        if "sidebar" not in value:
            return
        if self.kind not in CARD_KINDS:
            fail_definition("Only card layouts have a sidebar")
        self.fields(value["sidebar"])

    def block(self, raw: object) -> None:
        block = mapping(raw, {"key", "title", "titleKey", "rows"}, "layout block")
        self.node(block.get("key"))
        for name in ("title", "titleKey"):
            if name in block:
                text(block[name], name, minimum=0 if name == "title" else 3)
        for row in array(block.get("rows"), "layout rows", MAX_LAYOUT_FIELDS):
            self.row(row)

    def row(self, raw: object) -> None:
        row = mapping(raw, {"key", "columns"}, "layout row")
        self.node(row.get("key"))
        columns = array(
            row.get("columns"),
            "layout columns",
            MAX_TABLE_COLUMNS if self.kind == "list" else column_limit(self.kind),
        )
        if not columns:
            fail_definition("A layout row requires at least one column")
        for column in columns:
            self.column(column)

    def column(self, raw: object) -> None:
        column = mapping(raw, {"key", "fields", "width"}, "layout column")
        self.node(column.get("key"))
        if "width" in column:
            integer(column["width"], "column width", 60, 1600)
        if (
            self.kind in CARD_KINDS
            and len(array(column.get("fields"), "cell fields", 100)) > 1
        ):
            fail_definition("A card cell contains at most one field")
        self.fields(column.get("fields"))

    def widgets(self, raw: object, depth: int = 0) -> None:
        if depth > MAX_GROUP_DEPTH:
            fail_definition("Layout groups exceed depth budget")
        rectangles: list[tuple[int, float, int, float]] = []
        for item in array(
            raw,
            "widgets",
            MAX_CARD_PLACEMENTS if self.card_rows and depth == 0 else MAX_LAYOUT_FIELDS,
        ):
            widget = mapping(
                item,
                {
                    "id",
                    "kind",
                    "x",
                    "y",
                    "width",
                    "height",
                    "widthUnits",
                    "field",
                    "title",
                    "children",
                    "labelWidth",
                    "hideTitle",
                    "labelPosition",
                    "view",
                    "collectionStyle",
                    "analytics",
                    "miniTable",
                },
                "widget",
            )
            self.node(widget.get("id"))
            x = integer(widget.get("x"), "widget x", 0, 11)
            y = widget_units(widget.get("y"), "widget y", 0, 9999)
            width = integer(widget.get("width"), "widget width", 1, 12)
            height = widget_units(
                widget.get("height"), "widget height", HALF_WIDGET_UNIT, 100
            )
            if (
                widget.get("kind") != "analytics"
                and height != HALF_WIDGET_UNIT
                and height != int(height)
            ):
                fail_definition("Widget height must be half a unit or whole units")
            if x + width > GRID_COLUMNS:
                fail_definition("Widget exceeds 12 columns")
            if (not self.card_rows or depth > 0) and any(
                x < other_x + other_width
                and x + width > other_x
                and y < other_y + other_height
                and y + height > other_y
                for other_x, other_y, other_width, other_height in rectangles
            ):
                fail_definition("Overlapping widgets")
            rectangles.append((x, y, width, height))
            if "widthUnits" in widget:
                integer(widget["widthUnits"], "card width units", 1, 8)
            self.widget_content(widget, height, depth)

    def widget_content(
        self, widget: dict[str, object], height: float, depth: int
    ) -> None:
        kind = widget.get("kind")
        if kind not in {"field", "group", "actions", "relation", "analytics"}:
            fail_definition("Unknown widget kind")
        if (kind in {"field", "relation"}) != ("field" in widget) or (
            kind == "group"
        ) != ("children" in widget):
            fail_definition("Widget content does not match kind")
        if kind == "field":
            self.fields([widget["field"]])
        if (kind == "relation" and "view" not in widget) or (
            "view" in widget and kind not in ("field", "relation")
        ):
            fail_definition("Related views require view settings")
        if "view" in widget:
            if kind == "relation" and depth:
                fail_definition("Related views cannot be nested")
            self.related_view(widget)
        if "title" in widget:
            text(widget["title"], "widget title", minimum=0, maximum=200)
        if kind == "group":
            if height == HALF_WIDGET_UNIT:
                fail_definition("Groups require at least one unit")
            self.widgets(widget["children"], depth + 1)
        self.widget_label(widget)
        validate_mini_table_widget(widget)

    def analytics_column(self, object_key: str, column: object) -> None:
        key = display_key(column)
        if "." in key and self.paths:
            graph = self.paths.graph
            source = graph.definition(object_key)
            if source.archived:
                fail_definition(
                    "A related display field requires an active widget object"
                )
            display_target(source, key, graph)

    def widget_label(self, widget: dict[str, object]) -> None:
        if (widget.get("kind") == "analytics") != ("analytics" in widget):
            fail_definition("Analytics widgets require settings")
        if widget.get("kind") == "analytics":
            validate_analytics(widget["analytics"], record_column=self.analytics_column)
        if "hideTitle" in widget and not isinstance(widget["hideTitle"], bool):
            fail_definition("Invalid title visibility")
        if "labelPosition" in widget and widget["labelPosition"] not in ("left", "top"):
            fail_definition("Invalid label position")
        if "collectionStyle" in widget and (
            widget["collectionStyle"] != "chips" or widget.get("kind") != "field"
        ):
            fail_definition("Collection display requires a field widget")
        if "labelWidth" in widget:
            if widget.get("kind") not in {"group", "field"}:
                fail_definition("Only fields and groups configure label columns")
            integer(widget["labelWidth"], "label width", 1, 400)

    @staticmethod
    def related_widths(raw: object) -> None:
        if (
            not isinstance(raw, dict)
            or len(cast("dict[str, object]", raw)) > MAX_TABLE_COLUMNS
        ):
            fail_definition("Invalid related table column widths")
        for key, width in cast("dict[str, object]", raw).items():
            display_key(key)
            integer(width, "column width", 60, 1600)

    def related_view(self, widget: dict[str, object]) -> None:
        key = field_key(widget["field"])
        if self.definition.field(key).type != "relation_many":
            fail_definition("Related views require a multi-relation field")
        config = mapping(
            widget["view"],
            {
                "views",
                "columns",
                "cardFields",
                "calendarFields",
                "widths",
                "filters",
                "sort",
                "colors",
                "allowAdd",
            },
            "related view",
        )
        views = array(config.get("views"), "related views", 3)
        if not views or any(
            item not in ("table", "kanban", "calendar") for item in views
        ):
            fail_definition("Unknown related view")
        self.related_widths(config.get("widths", {}))
        for name in ("columns", "cardFields", "calendarFields"):
            for field in array(config.get(name, []), name, 100):
                if name == "calendarFields":
                    field_key(field)
                else:
                    display_key(field)
        widths = cast("dict[str, object]", config.get("widths", {}))
        for path in [
            *widths,
            *cast("list[str]", config.get("columns", [])),
            *cast("list[str]", config.get("cardFields", [])),
        ]:
            if "." in path and self.paths:
                for target in relation_targets(self.definition, key, self.paths.graph):
                    display_target(target, path, self.paths.graph)
        if "allowAdd" in config and not isinstance(config["allowAdd"], bool):
            fail_definition("Invalid related add permission")
        array(config.get("filters", []), "view filters", 20)
        self.related_options(config)

    def related_options(self, config: dict[str, object]) -> None:
        if "sort" in config:
            sort = mapping(config["sort"], {"field", "direction"}, "view sort")
            field_key(sort.get("field"))
            if sort.get("direction") not in ("asc", "desc"):
                fail_definition("Invalid related view sort")
        if "colors" in config:
            colors = config["colors"]
            if not isinstance(colors, dict):
                fail_definition("Invalid related view colors")
            for color in cast("dict[str, object]", colors).values():
                if not isinstance(color, str) or not re.fullmatch(
                    r"#[a-fA-F0-9]{6}", color
                ):
                    fail_definition("Invalid related view color")

    def left_widgets(self, value: dict[str, object]) -> None:
        if "main" in value:
            if "left" in value:
                fail_definition("Use main, not the historical left field list")
            main = mapping(
                value["main"],
                {
                    "id",
                    "kind",
                    "x",
                    "y",
                    "width",
                    "height",
                    "title",
                    "children",
                    "labelWidth",
                    "hideTitle",
                    "labelPosition",
                },
                "main widget",
            )
            if main.get("kind") != "group":
                fail_definition("The fixed main widget must be a field group")
            self.widgets([main])
            children = cast("list[dict[str, object]]", main["children"])
            if any(child.get("kind") != "field" for child in children):
                fail_definition("The main widget accepts field placements only")
            self.used_fields.clear()
            left = array(
                value.get("leftWidgets", []), "left widgets", MAX_LAYOUT_FIELDS
            )
            if any(
                isinstance(item, dict)
                and cast("dict[str, object]", item).get("kind") == "relation"
                for item in left
            ):
                fail_definition("Related views require a tab")
            self.widgets(left)
        else:
            self.fields(value.get("left"))
            if "leftWidgets" in value:
                fail_definition("Additional left widgets require the main group")

    def task_templates(self, templates: object) -> None:
        if self.definition.key != "Task" or not isinstance(templates, dict):
            fail_definition("Only tasks support list templates")
        for scope, children in cast("dict[str, object]", templates).items():
            if not re.fullmatch(
                r"(?:list:[0-9a-f-]{36}|crm:[a-zA-Z][a-zA-Z0-9_]{0,62}|inbox)",
                scope,
            ):
                fail_definition("Invalid task list template key")
            validator = _LayoutValidator(self.definition, self.kind, paths=self.paths)
            validator.widgets(children)
            for child in array(children, "task template fields", MAX_LAYOUT_FIELDS):
                if (
                    not isinstance(child, dict)
                    or cast("dict[str, object]", child).get("kind") != "field"
                ):
                    fail_definition("Task templates contain field placements")

    def task_field_scopes(self, value: dict[str, object]) -> None:
        if "taskFieldScopes" not in value:
            return
        scopes = value["taskFieldScopes"]
        if self.definition.key != "Task" or not isinstance(scopes, dict):
            fail_definition("Only tasks support field scopes")
        fields = {field.key: field for field in readable_fields(self.definition)}
        for key, scope in cast("dict[str, object]", scopes).items():
            field = fields.get(key[1:] if key in AUDIT_FIELDS else key)
            if (
                field is None
                or field.archived
                or not isinstance(scope, str)
                or not re.fullmatch(
                    r"(?:all|inbox|(?:list|board):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|crm:[a-zA-Z][a-zA-Z0-9_]{0,62})",
                    scope,
                )
            ):
                fail_definition("Invalid task field scope")
            if scope != "all" and (field.required or field.rules.get("required")):
                fail_definition("Required task fields must be visible in all tasks")

    def record(self, value: dict[str, object]) -> None:
        self.card_rows = value.get("formatVersion") == CARD_LAYOUT_FORMAT_VERSION
        validate_mini_table_catalog(value, self.definition, self.paths)
        if self.kind != "detail" or any(
            key in value for key in ("blocks", "fields", "sidebar")
        ):
            fail_definition("Widget layouts use the canonical detail document")
        if "taskListTemplates" in value:
            self.task_templates(value["taskListTemplates"])
        self.task_field_scopes(value)
        self.left_widgets(value)
        self.record_sections(value)
        if self.card_rows:
            validate_card_structure(value, self.card_capacity)
            if "fullLayout" in value:
                if self.card_capacity != STANDARD_CARD_UNITS:
                    fail_definition("Nested card variants are not supported")
                full = mapping(value["fullLayout"], VARIANT_KEYS, "full card layout")
                self.full_validator = _LayoutValidator(
                    self.definition,
                    self.kind,
                    snapshot=self.snapshot,
                    card_capacity=8,
                    paths=self.paths,
                )
                self.full_validator.record(
                    {**full, "formatVersion": CARD_LAYOUT_FORMAT_VERSION}
                )
        elif any(key in value for key in ("cardTabs", "startCardTab", "fullLayout")):
            fail_definition("Card variants require formatVersion 5")
        self.legacy_layouts(value)

    def record_sections(self, value: dict[str, object]) -> None:
        limit = (
            MAX_CARD_SECTIONS
            if value.get("formatVersion") == CARD_LAYOUT_FORMAT_VERSION
            else 50
        )
        tabs = array(value.get("tabs"), "record tabs", limit)
        if not tabs:
            fail_definition("Record layout requires at least one tab")
        tab_ids: set[str] = set()
        for raw_tab in tabs:
            tab = mapping(
                raw_tab,
                {
                    "id",
                    "title",
                    "titleKey",
                    "widgets",
                    "rows",
                    "expandedOnOpen",
                    "independentFields",
                },
                "record tab",
            )
            for flag in ("expandedOnOpen", "independentFields"):
                if flag in tab and not isinstance(tab[flag], bool):
                    fail_definition(f"Section {flag} must be a boolean")
            self.node(tab.get("id"))
            tab_ids.add(str(tab["id"]))
            for name in ("title", "titleKey"):
                if name in tab:
                    text(
                        tab[name],
                        name,
                        minimum=0 if name == "title" else 3,
                        maximum=200,
                    )
            if self.card_rows:
                self.used_fields.clear()
            widgets = array(
                tab.get("widgets"),
                "widgets",
                MAX_CARD_PLACEMENTS if self.card_rows else MAX_LAYOUT_FIELDS,
            )
            self.widgets(widgets)
        if value.get("startTab") not in tab_ids:
            fail_definition("Starting tab must exist")

    def legacy_layouts(self, value: dict[str, object]) -> None:
        for raw_legacy in array(value.get("legacyLayouts", []), "legacy layouts", 5):
            legacy = mapping(
                raw_legacy,
                {"formatVersion", "entity", "kind", "blocks", "fields", "sidebar"},
                "legacy layout",
            )
            if (
                legacy.get("formatVersion") not in (2, 3)
                or legacy.get("entity") != self.definition.key
                or legacy.get("kind") not in CARD_KINDS | MOBILE_KINDS
            ):
                fail_definition("Invalid legacy layout snapshot")
            # Historical export data may refer to fields archived or removed later.
            # Validate its structure, without making it an active placement again.
            parse_layout(legacy, self.definition, snapshot=True)

    def document(self, value: dict[str, object]) -> None:
        if value.get("formatVersion") in (
            WIDGET_LAYOUT_FORMAT_VERSION,
            CARD_LAYOUT_FORMAT_VERSION,
        ):
            self.record(value)
            return
        if any(
            key in value
            for key in (
                "left",
                "main",
                "leftWidgets",
                "tabs",
                "startTab",
                "legacyLayouts",
                "taskListTemplates",
                "taskFieldScopes",
                "cardTabs",
                "startCardTab",
                "fullLayout",
                "miniTableDefaults",
                "miniTablePresets",
            )
        ):
            fail_definition("Widget layout requires formatVersion 4")
        self.sidebar(value)
        if self.kind in FLAT_KINDS:
            if "blocks" in value:
                fail_definition("This layout is a flat field list")
            self.fields(value.get("fields"))
            if self.kind == "kanban" and not self.used_fields:
                fail_definition("Kanban layout requires at least one field")
        else:
            if "fields" in value:
                fail_definition("Structured layout uses blocks")
            for block in array(value.get("blocks"), "layout blocks", 50):
                self.block(block)


def list_appearance_only(value: dict[str, object]) -> bool:
    return (
        value.get("kind") == "list"
        and value.get("formatVersion") in {2, 3}
        and set(value) == {"formatVersion", "entity", "kind", "tableColoring"}
    )


def _validate_table_appearance(
    value: dict[str, object], definition: ObjectDefinition, kind: str
) -> bool:
    if "tableColoring" not in value:
        return False
    if kind != "list":
        fail_definition("Table coloring requires a list layout")
    appearance_only = list_appearance_only(value)
    if "blocks" not in value and not appearance_only:
        fail_definition("A list appearance source cannot contain layout placements")
    spec = parse_coloring(value["tableColoring"], readable_fields(definition))
    validate_coloring(spec, definition)
    value["tableColoring"] = coloring_payload(spec)
    return appearance_only


def parse_layout(
    raw: object,
    definition: ObjectDefinition,
    *,
    snapshot: bool = False,
    paths: LayoutDisplayPaths | None = None,
) -> LayoutDocument:
    value = mapping(
        raw,
        {
            "formatVersion",
            "entity",
            "kind",
            "blocks",
            "fields",
            "sidebar",
            "left",
            "main",
            "leftWidgets",
            "tabs",
            "startTab",
            "legacyLayouts",
            "taskListTemplates",
            "taskFieldScopes",
            "cardTabs",
            "startCardTab",
            "fullLayout",
            "miniTableDefaults",
            "miniTablePresets",
            "tableColoring",
        },
        "layout",
    )
    if (
        value.get("formatVersion")
        not in (
            2,
            LAYOUT_FORMAT_VERSION,
            WIDGET_LAYOUT_FORMAT_VERSION,
            CARD_LAYOUT_FORMAT_VERSION,
        )
        or value.get("entity") != definition.key
    ):
        fail_definition(
            "Layout must use formatVersion 2, 3, 4 or 5 and the correct entity"
        )
    kind = text(value.get("kind"), "layout kind")
    if kind not in KINDS:
        fail_definition("Unsupported layout kind")
    value = normalize_layout(value)
    appearance_only = _validate_table_appearance(value, definition, kind)
    validator = _LayoutValidator(definition, kind, snapshot=snapshot, paths=paths)
    widgets = value.get("formatVersion") in (
        WIDGET_LAYOUT_FORMAT_VERSION,
        CARD_LAYOUT_FORMAT_VERSION,
    )
    if not appearance_only:
        validator.document(value)
    if value.get("formatVersion") == CARD_LAYOUT_FORMAT_VERSION:
        synchronize_card_fields(value)
    if not snapshot and kind in CARD_KINDS | MOBILE_KINDS:
        _append_required_fields(value, definition, validator, kind, widgets=widgets)
        if validator.full_validator is not None:
            _append_required_fields(
                cast("dict[str, object]", value["fullLayout"]),
                definition,
                validator.full_validator,
                kind,
                widgets=True,
            )
        _LayoutValidator(definition, kind, paths=paths).document(value)
    encoded = json.dumps(
        value, sort_keys=True, ensure_ascii=False, separators=(",", ":")
    )
    size_limit = (
        MAX_CARD_LAYOUT_BYTES
        if value.get("formatVersion") == CARD_LAYOUT_FORMAT_VERSION
        else MAX_LAYOUT_BYTES
    )
    if len(encoded.encode("utf-8")) > size_limit:
        fail_definition("Layout exceeds the source size budget")
    return LayoutDocument(definition.key, kind, encoded)


def _append_required_fields(
    value: dict[str, object],
    definition: ObjectDefinition,
    validator: _LayoutValidator,
    kind: str,
    *,
    widgets: bool,
) -> None:
    destination = "left" if widgets else "fields" if kind in MOBILE_KINDS else "sidebar"
    missing = [
        field.key
        for field in definition.fields
        if field.required
        and not field.archived
        and field.config.get("pipelineRole") != "enteredAt"
        and field.key not in validator.all_fields
    ]
    if widgets and "main" in value:
        main = cast("dict[str, object]", value["main"])
        children = cast("list[dict[str, object]]", main["children"])
        y = max(
            (
                float(str(child["y"])) + float(str(child["height"]))
                for child in children
            ),
            default=0,
        )
        for key in missing:
            widget_id = unique_node_key(validator.node_keys, f"required-{key}")
            children.append(
                {
                    "id": widget_id,
                    "kind": "field",
                    "field": key,
                    "x": 0,
                    "y": y,
                    "width": 12,
                    "height": 1,
                }
            )
            y += 1
    else:
        fields = cast("list[str]", value.get(destination, []))
        value[destination] = fields + missing


def _default_task_card(definition: ObjectDefinition, keys: list[str]) -> LayoutDocument:
    work_rows = (
        ("name",),
        ("dueAt", "allDay"),
        ("startAt", "scheduledEndAt", "duration"),
        ("assignee", "priority", "completed"),
        ("lists", "contexts"),
        ("description",),
        ("parent", "subtasks"),
    )
    info = ["completedAt", *AUDIT_FIELDS]
    placed = {key for row in work_rows for key in row} | set(info)
    extras = [(key,) for key in keys if key not in placed]
    readable = set(keys) | set(AUDIT_FIELDS)
    blocks: list[dict[str, object]] = []
    for name, title, fields in (
        ("main", "taskOverview", [*work_rows, *extras]),
        ("info", "taskRecordInfo", [(key,) for key in info]),
    ):
        rows: list[dict[str, object]] = []
        for index, row in enumerate(fields):
            columns = [
                {"key": f"{name}Field{index}Col{column}", "fields": [key]}
                for column, key in enumerate(row)
                if key in readable
            ]
            if columns:
                rows.append({"key": f"{name}Row{index}", "columns": columns})
        blocks.append({"key": name, "titleKey": title, "rows": rows})
    return parse_layout(
        {
            "formatVersion": 2,
            "entity": definition.key,
            "kind": "detail",
            "blocks": blocks,
        },
        definition,
    )


_DEFAULT_MAIN_FIELDS = {
    "Booking": ("startAt", "scheduledEndAt", "responsible", "task"),
    "Group": ("description", "disabled"),
    "Occupancy": ("startAt", "scheduledEndAt", "quantity", "resource", "performer"),
    "Performer": (
        "section",
        "contact",
        "wipLimit",
        "showInCalendar",
        "timeZone",
        "workingHours",
    ),
    "PlanningResource": (
        "section",
        "capacity",
        "showInCalendar",
        "timeZone",
        "workingHours",
    ),
    "ResourceSection": ("kind",),
    "Role": ("description", "disabled"),
    "Tag": ("color", "isPrivate", "owner"),
    "TaskList": ("folder", "color", "icon", "owner"),
    "TaskListFolder": ("owner", "lists"),
    "User": ("username", "email", "accountType"),
}


def default_layout(definition: ObjectDefinition, kind: str) -> LayoutDocument:
    if kind not in KINDS:
        fail_definition("Unknown layout kind")
    keys = [
        item.key
        for item in definition.fields
        if not item.archived and item.config.get("pipelineRole") != "enteredAt"
    ][:100]
    if definition.key == "Task" and kind == "detail":
        return _default_task_card(
            definition, [key for key in keys if not definition.field(key).hidden]
        )
    sidebar = [key for key in keys if key == definition.owner_field] + list(
        AUDIT_FIELDS
    )
    payload: dict[str, object] = {
        "formatVersion": 2,
        "entity": definition.key,
        "kind": kind,
    }
    if kind == "kanban":
        payload["fields"] = [definition.title_field]
    elif kind in MOBILE_KINDS:
        payload["fields"] = [key for key in keys if key not in sidebar] + sidebar
    else:
        if kind in CARD_KINDS:
            preferred = _DEFAULT_MAIN_FIELDS.get(definition.key, ())
            sidebar = [key for key in preferred if key in keys]
            if (
                definition.owner_field
                and definition.owner_field in keys
                and definition.owner_field not in sidebar
            ):
                sidebar.append(definition.owner_field)
            keys = [key for key in keys if key not in sidebar]
            payload["sidebar"] = sidebar
        blocks: list[dict[str, object]] = [
            {
                "key": "main",
                "rows": [
                    {
                        "key": "mainRow",
                        "columns": [{"key": "mainColumn", "fields": keys}],
                    }
                ],
            }
        ]
        if kind in CARD_KINDS:
            blocks[0]["titleKey"] = "details"
            blocks.append(
                {
                    "key": "audit",
                    "titleKey": "taskRecordInfo",
                    "rows": [
                        {
                            "key": "auditRow",
                            "columns": [
                                {"key": "auditColumn", "fields": list(AUDIT_FIELDS)}
                            ],
                        }
                    ],
                }
            )
        payload["blocks"] = blocks
    return parse_layout(payload, definition)


def column_limit(kind: str) -> int:
    return (
        1 if kind.startswith("mobile_") else 2 if kind in {"compact", "create"} else 4
    )


def normalize_layout(value: dict[str, object]) -> dict[str, object]:
    """Upgrade legacy multi-field cells losslessly, before strict validation."""
    result = deepcopy(value)
    kind = str(result.get("kind"))
    if result.get("formatVersion") != LEGACY_LAYOUT_FORMAT_VERSION and not (
        result.get("formatVersion") == LAYOUT_FORMAT_VERSION and kind == "create"
    ):
        return result
    result["formatVersion"] = LAYOUT_FORMAT_VERSION
    if kind not in CARD_KINDS:
        return result
    limit = column_limit(kind)
    for raw_block in array(result.get("blocks"), "layout blocks", 50):
        block = mapping(raw_block, {"key", "title", "titleKey", "rows"}, "layout block")
        rows: list[object] = []
        for raw_row in array(block.get("rows"), "layout rows", MAX_LAYOUT_FIELDS):
            row = mapping(raw_row, {"key", "columns"}, "layout row")
            columns = array(row.get("columns"), "layout columns", 100)
            if not columns:
                fail_definition("A layout row requires at least one column")
            cells: list[dict[str, object]] = []
            for raw_column in columns:
                column = mapping(
                    raw_column, {"key", "fields", "width"}, "layout column"
                )
                fields = array(column.get("fields"), "layout fields", 100)
                legacy_key = hashlib.sha256(str(column["key"]).encode()).hexdigest()[
                    :20
                ]
                cells.extend(
                    {
                        **column,
                        "key": column["key"]
                        if index == 0
                        else f"legacy{legacy_key}Part{index}",
                        "fields": fields[index : index + 1],
                    }
                    for index in range(max(1, len(fields)))
                )
            rows.extend(
                {
                    "key": row["key"]
                    if index == 0
                    else f"{str(row['key'])[:45]}Part{index}",
                    "columns": cells[index : index + limit],
                }
                for index in range(0, len(cells), limit)
            )
        # mapping returns the same dictionary; keep original titles and ordering.
        block["rows"] = rows
    return result


def _task_main_children(
    main: dict[str, object],
    templates: dict[str, list[dict[str, object]]],
    layout: dict[str, object],
    template: str | None,
) -> list[dict[str, object]]:
    base = cast("list[dict[str, object]]", main["children"])
    selected = templates.get(template or "", base)
    scopes = cast("dict[str, str]", layout.get("taskFieldScopes", {}))
    if not scopes:
        return selected
    children = list(selected)
    used = {str(child["field"]) for child in children}
    ids = {str(main["id"]), *(str(child["id"]) for child in children)}
    others = list(cast("list[dict[str, object]]", layout.get("leftWidgets", [])))
    for tab in cast("list[dict[str, object]]", layout.get("tabs", [])):
        ids.add(str(tab["id"]))
        others.extend(cast("list[dict[str, object]]", tab["widgets"]))
    while others:
        widget = others.pop()
        ids.add(str(widget["id"]))
        if layout.get("formatVersion") != CARD_LAYOUT_FORMAT_VERSION:
            used.add(str(widget.get("field", "")))
        others.extend(cast("list[dict[str, object]]", widget.get("children", [])))
    y = max(
        (float(str(item["y"])) + float(str(item["height"])) for item in children),
        default=0,
    )
    for placements in (base, *templates.values()):
        for item in placements:
            key = str(item["field"])
            if key in scopes and key not in used:
                used.add(key)
                children.append(
                    {**item, "id": unique_node_key(ids, str(item["id"])), "y": y}
                )
                y += float(str(item["height"]))
    return children


def _project_task_field_scopes(
    result: dict[str, object], visible: Callable[[str], bool]
) -> None:
    if "taskFieldScopes" in result:
        result["taskFieldScopes"] = {
            key: scope
            for key, scope in cast("dict[str, str]", result["taskFieldScopes"]).items()
            if visible(key)
        }


def _project_card_variant(
    value: dict[str, object],
    context: dict[str, object],
    visible: Callable[[str], bool],
    template: str | None,
) -> None:
    templates = cast(
        "dict[str, list[dict[str, object]]]", value.pop("taskListTemplates", {})
    )
    if "main" in value:
        main = cast("dict[str, object]", value["main"])
        main["children"] = _project_widgets(
            _task_main_children(main, templates, context, template),
            visible,
        )
        value["leftWidgets"] = _project_widgets(
            cast("list[dict[str, object]]", value.get("leftWidgets", [])),
            visible,
        )
    else:
        value["left"] = [
            key for key in cast("list[str]", value["left"]) if visible(key)
        ]
    for section in cast("list[dict[str, object]]", value["tabs"]):
        section["widgets"] = _project_widgets(
            cast("list[dict[str, object]]", section["widgets"]),
            visible,
        )
        project_card_rows(section)


def _projected_layout_source(
    document: LayoutDocument, definition: ObjectDefinition
) -> dict[str, object]:
    result = document.payload()
    if list_appearance_only(result):
        return default_layout(definition, "list").payload()
    result.pop("tableColoring", None)
    return result


def project_layout(
    document: LayoutDocument, decision: RecordDecision, template: str | None = None
) -> dict[str, object]:
    result = _projected_layout_source(document, decision.definition)

    def visible(key: str) -> bool:
        if "." in key:
            return path_visible(decision, key)
        if key in AUDIT_FIELDS:
            return decision.field_readable(key[1:])
        if document.kind in {"list", "kanban"}:
            field = next(
                (
                    item
                    for item in readable_fields(decision.definition)
                    if item.key == key
                ),
                None,
            )
            if field is not None and field.type == "rich_text":
                return False
        return decision.field_readable(key)

    if result.get("formatVersion") in (
        WIDGET_LAYOUT_FORMAT_VERSION,
        CARD_LAYOUT_FORMAT_VERSION,
    ):
        project_mini_tables(result, visible)
        result.pop("legacyLayouts", None)  # Export snapshots are administration-only.
        _project_task_field_scopes(result, visible)
        _project_card_variant(result, result, visible, template)
        project_widget_paths(result, decision)
        if "fullLayout" in result:
            full = cast("dict[str, object]", result["fullLayout"])
            _project_card_variant(full, {**result, **full}, visible, template)
            project_widget_paths(full, decision)
    elif document.kind in FLAT_KINDS:
        result["fields"] = [
            key for key in cast("list[str]", result["fields"]) if visible(key)
        ]
    else:
        result["blocks"] = _project_blocks(
            cast("list[dict[str, object]]", result["blocks"]),
            visible,
        )
    if document.kind in CARD_KINDS and result.get("formatVersion") not in (
        WIDGET_LAYOUT_FORMAT_VERSION,
        CARD_LAYOUT_FORMAT_VERSION,
    ):
        result["sidebar"] = [
            key for key in cast("list[str]", result.get("sidebar", [])) if visible(key)
        ]
    # Public version depends only on projected data, not hidden source fields.
    result["revision"] = hashlib.sha256(
        json.dumps(result, sort_keys=True, ensure_ascii=False).encode()
    ).hexdigest()
    return result


def _project_widgets(
    widgets: list[dict[str, object]], visible: Callable[[str], bool]
) -> list[dict[str, object]]:
    result: list[dict[str, object]] = []
    for widget in widgets:
        if widget.get("kind") in {"field", "relation"} and not visible(
            str(widget["field"])
        ):
            continue
        if widget.get("kind") == "group":
            children = cast("list[dict[str, object]]", widget["children"])
            widget["children"] = _project_widgets(children, visible)
            if children and not widget["children"]:
                continue
        result.append(widget)
    return result


def _project_blocks(
    blocks: list[dict[str, object]], visible: Callable[[str], bool]
) -> list[dict[str, object]]:
    projected: list[dict[str, object]] = []
    for block in blocks:
        rows = _project_rows(cast("list[dict[str, object]]", block["rows"]), visible)
        if rows:
            block["rows"] = rows
            projected.append(block)
    return projected


def _project_rows(
    rows: list[dict[str, object]], visible: Callable[[str], bool]
) -> list[dict[str, object]]:
    projected: list[dict[str, object]] = []
    for row in rows:
        columns: list[dict[str, object]] = []
        for column in cast("list[dict[str, object]]", row["columns"]):
            column["fields"] = [
                key for key in cast("list[str]", column["fields"]) if visible(key)
            ]
            if column["fields"]:
                columns.append(column)
        if columns:
            row["columns"] = columns
            projected.append(row)
    return projected
