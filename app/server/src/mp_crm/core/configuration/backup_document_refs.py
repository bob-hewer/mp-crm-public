"""Resolve literals in the authored slots which name records or task graph nodes."""

import json
from collections.abc import Iterator, Mapping
from copy import deepcopy
from dataclasses import dataclass, field

from pydantic import ValidationError

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_plan import json_object
from mp_crm.core.configuration.backup_projection import (
    DocumentRecordReference,
    DocumentReference,
    DocumentResourceReference,
    Row,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.workflows.definition import Definition
from mp_crm.records.field_catalogue import AUTHOR_KEYS


@dataclass
class DocumentReferences:
    records: Mapping[str, str]
    boards: Mapping[str, str]
    relation_fields: dict[tuple[str, str], str | None]
    # The containing resource may be declined. Check only accepted resources.
    required: list[DocumentReference] = field(default_factory=list[DocumentReference])

    def record(self, value: object, target: str | None, path: str) -> object:
        if is_string_object(value) and set(value) == {"objectKey", "recordId"}:
            owner = value.get("objectKey")
            if isinstance(owner, str):
                return value | {"recordId": self.record(value["recordId"], owner, path)}
        if is_object_array(value):
            return [self.record(item, target, path) for item in value]
        if isinstance(value, str):
            local = self.records.get(value, value)
            self.required.append(DocumentRecordReference(path, value, local, target))
            return local
        # Expressions, context bindings and explicit null have no literal target.
        return value

    def filters(self, filters: object, owner: str) -> None:
        if not is_object_array(filters):
            return
        for item in filters:
            if not is_string_object(item):
                continue
            if "filters" in item:
                self.filters(item["filters"], owner)
            key = item.get("field")
            if not isinstance(key, str) or "value" not in item:
                continue
            if item.get("op") in (
                "has",
                "not_has",
                "has_task_resource",
                "not_has_task_resource",
            ):
                item["value"] = self.record(item["value"], None, key)
                continue
            parent, separator, leaf = key.partition(".")
            target_owner = (
                self.relation_fields.get((owner, parent)) if separator else owner
            )
            field_key = leaf if separator else parent
            if field_key in AUTHOR_KEYS:
                item["value"] = self.record(item["value"], "User", key)
            elif (
                target_owner is not None
                and (target_owner, field_key) in self.relation_fields
            ):
                item["value"] = self.record(
                    item["value"], self.relation_fields[target_owner, field_key], key
                )

    def _widgets(self, widgets: object, layout_owner: str = "") -> None:
        if not is_object_array(widgets):
            return
        for widget in widgets:
            if not is_string_object(widget):
                continue
            analytics = widget.get("analytics")
            if widget.get("kind") == "analytics" and is_string_object(analytics):
                owner = str(analytics.get("objectKey"))
                self.filters(analytics.get("filters"), owner)
                self._preset(analytics.get("presetId"), owner, "analytics.presetId")
            elif widget.get("kind") == "group":
                self._widgets(widget.get("children"), layout_owner)
            elif is_string_object(view := widget.get("view")):
                related_owner = self.relation_fields.get(
                    (layout_owner, str(widget.get("field")))
                )
                self.filters(view.get("filters"), related_owner or "")

    def _tabs(self, document: Row, layout_owner: str = "") -> None:
        tabs = document.get("tabs")
        if is_object_array(tabs):
            for tab in tabs:
                if is_string_object(tab):
                    self._widgets(tab.get("widgets"), layout_owner)

    def _preset(self, value: object, owner: str, field_name: str) -> None:
        if isinstance(value, str):
            self.required.append(
                DocumentResourceReference(field_name, "mp_filter_preset", value, owner)
            )

    def preferences(self, values: Row) -> None:
        scopes = values.get("scopes")
        if is_string_object(scopes):
            for key in ("dashboard", "objectViews"):
                if is_string_object(section := scopes.get(key)):
                    self._preference_values(section)
        else:
            self._preference_values(values)

    def _preference_values(self, values: Row) -> None:
        if is_string_object(dashboard := values.get("dashboard")):
            if is_string_object(groups := dashboard.get("filters")):
                for owner, filters in groups.items():
                    self.filters(filters, owner)
            self._tabs(dashboard)
        if is_string_object(objects := values.get("records")):
            for owner, settings in objects.items():
                if is_string_object(settings) and is_string_object(
                    metrics := settings.get("metricPresets")
                ):
                    for key, preset in metrics.items():
                        self._preset(preset, owner, f"metricPresets.{key}")

    def _scope(self, value: str, field_name: str) -> str:
        kind, _, key = value.partition(":")
        if kind == "list":
            return f"list:{self.record(key, 'TaskList', field_name)}"
        if kind == "board":
            target = self.boards.get(key, key)
            self.required.append(
                DocumentResourceReference(field_name, "mp_task_board", target, None)
            )
            return f"board:{target}"
        return value

    def layout(self, row: Row, owner: str) -> None:
        self._tabs(row, owner)
        self._widgets(row.get("leftWidgets"), owner)
        if is_string_object(scopes := row.get("taskFieldScopes")):
            for key, scope in scopes.items():
                if isinstance(scope, str):
                    scopes[key] = self._scope(scope, f"taskFieldScopes.{key}")
        if is_string_object(templates := row.get("taskListTemplates")):
            projected = {
                self._scope(key, "taskListTemplates"): value
                for key, value in templates.items()
            }
            if len(projected) != len(templates):
                msg = "Multiple task list templates resolve to one list"
                raise InvalidBackupError(msg)
            row["taskListTemplates"] = projected
        if is_string_object(full := row.get("fullLayout")):
            self.layout(full, owner)

    def configuration(self, section: str, row: Row) -> None:
        if section.startswith("pipeline:"):
            config = row.get("configuration")
            models = config.get("pipelines") if is_string_object(config) else None
            if is_object_array(models):
                for model in models:
                    if is_string_object(model):
                        self.pipeline(model, str(row.get("objectKey")))
        elif section == "instancePreferences":
            self.preferences(row)
        elif section.startswith("layout:"):
            self.layout(row, str(row.get("entity")))
        elif is_string_object(draft := row.get("draft")):
            self.workflow(draft)
        else:
            msg = "Invalid workflow draft section"
            raise InvalidBackupError(msg)

    def pipeline(self, model: Row, owner: str) -> None:
        """Project literal record references in a pipeline or task board."""
        for member in ("stages", "transitions"):
            nodes = model.get(member)
            if not is_object_array(nodes):
                continue
            for node in nodes:
                if not is_string_object(node):
                    continue
                self.filters(node.get("conditions"), owner)
                effects = node.get("effects")
                if not is_object_array(effects):
                    continue
                for effect in effects:
                    if not is_string_object(effect) or effect.get("kind") != "set":
                        continue
                    key = effect.get("field")
                    if isinstance(key, str) and (owner, key) in self.relation_fields:
                        effect["value"] = self.record(
                            effect.get("value"), self.relation_fields[owner, key], key
                        )

    def _node(self, node: Row) -> None:
        config = node.get("config")
        if not is_string_object(config):
            return
        kind = node.get("kind")
        if kind in {"form", "approval"} and "assigneeId" in config:
            config["assigneeId"] = self.record(
                config["assigneeId"], "User", "assigneeId"
            )
        if kind not in {
            "create",
            "read",
            "update",
            "delete",
            "restore",
            "relate",
            "unrelate",
        }:
            return
        self._record_node(config)
        if (
            isinstance(target := config.get("targetObject"), str)
            and "targetId" in config
        ):
            config["targetId"] = self.record(config["targetId"], target, "targetId")
        if is_string_object(move := config.get("taskTransition")):
            for column, target_key in (
                ("listId", "TaskList"),
                ("responsibleId", "User"),
            ):
                if column in move:
                    move[column] = self.record(move[column], target_key, column)
            for column in ("boardId", "sourceBoardId", "stageId"):
                if isinstance(value := move.get(column), str):
                    move[column] = self.boards.get(value, value)

    def _record_node(self, config: Row) -> None:
        owner = config.get("objectKey")
        if isinstance(owner, str):
            if "recordId" in config:
                config["recordId"] = self.record(config["recordId"], owner, "recordId")
            self.filters(config.get("filters"), owner)
            if is_string_object(values := config.get("values")):
                for key in values:
                    if (owner, key) in self.relation_fields:
                        values[key] = self.record(
                            values[key], self.relation_fields[owner, key], key
                        )

    def _graph(self, graph: object) -> None:
        if not is_string_object(graph) or not is_object_array(
            nodes := graph.get("nodes")
        ):
            return
        for node in nodes:
            if is_string_object(node):
                self._node(node)
                if node.get("kind") == "foreach":
                    self._graph(node.get("body"))

    def workflow(self, document: Row) -> None:
        trigger = document.get("trigger")
        if is_string_object(trigger) and is_string_object(
            config := trigger.get("config")
        ):
            # The principal is portable. Only a separate, local authenticated
            # publication audit can authorize background execution.
            if "publisherId" in config:
                config["publisherId"] = self.record(
                    config["publisherId"], "User", "publisherId"
                )
            for name in ("webhook", "timer"):
                if is_string_object(actor := config.get(name)) and "actorId" in actor:
                    actor["actorId"] = self.record(actor["actorId"], "User", "actorId")
            if is_string_object(event := config.get("event")):
                self.filters(event.get("filters"), str(trigger.get("object_key", "")))
                if event.get("relation_id") is not None:
                    if not event.get("relation_key"):
                        msg = "Workflow event registry ID requires its relation key"
                        raise InvalidBackupError(msg)
                    event["relation_id"] = None
        self._graph(document.get("graph"))

    def supplemental(self, token: str, row: Row) -> Row:
        table = token.partition("/")[0]
        if table == "mp_user_preference":
            values = json_object(str(row.get("values_json")).encode())
            original = pack_json(values)
            self.preferences(values)
            if original != pack_json(values):
                return row | {"values_json": pack_json(values).decode()}
        if table == "mp_task_board" and is_string_object(
            model := row.get("definition")
        ):
            projected = deepcopy(model)
            self.pipeline(projected, "Task")
            return row | {"definition": projected}
        if table == "mp_workflow_version":
            return self.version(
                row, json_object(str(row.get("definition_json")).encode())
            )
        if table == "mp_workflow":
            document = json_object(str(row.get("draft_json")).encode())
            before = pack_json(document)
            self.workflow(document)
            if pack_json(document) != before:
                return row | {"draft_json": pack_json(document).decode()}
        if table == "mp_filter_preset":
            try:
                filters = json.loads(str(row.get("conditions")))
            except (ValueError, RecursionError) as exc:
                msg = "Invalid filter preset conditions in archive"
                raise InvalidBackupError(msg) from exc
            before = pack_json(filters)
            self.filters(filters, str(row.get("object_id")))
            if pack_json(filters) != before:
                return row | {"conditions": pack_json(filters).decode()}
        return row

    def version(self, row: Row, document: Row) -> Row:
        previous = pack_json(document)
        self.workflow(document)
        encoded = pack_json(document)
        if previous == encoded:
            return row
        try:
            if Definition.model_validate_json(previous).checksum() != row.get(
                "checksum"
            ):
                msg = "Published workflow checksum mismatch"
                raise InvalidBackupError(msg)
            checksum = Definition.model_validate(document).checksum()
        except ValidationError as exc:
            msg = "Invalid published workflow definition in backup"
            raise InvalidBackupError(msg) from exc
        return row | {"definition_json": encoded.decode(), "checksum": checksum}


def relation_field_targets(entities: list[Row]) -> dict[tuple[str, str], str | None]:
    fields: dict[tuple[str, str], str | None] = {}
    for entity in entities:
        owner = str(entity.get("key", ""))
        if is_string_object(definitions := entity.get("fields")):
            for field_key, definition in definitions.items():
                if is_string_object(definition) and definition.get("type") in (
                    "relation",
                    "relation_many",
                ):
                    fields.setdefault((owner, field_key), None)
        if not is_string_object(relations := entity.get("relations")):
            continue
        for key, spec in relations.items():
            if not is_string_object(spec):
                continue
            target = spec.get("target")
            fields[owner, str(spec.get("sourceField", key))] = (
                target if isinstance(target, str) else None
            )
            for address in _inverse_fields(spec):
                fields[address] = owner
    return fields


def _inverse_fields(spec: Row) -> Iterator[tuple[str, str]]:
    target, inverse = spec.get("target"), spec.get("targetField")
    if isinstance(target, str) and isinstance(inverse, str):
        yield target, inverse
    if is_string_object(endpoints := spec.get("targetEndpoints")):
        for target_key, endpoint in endpoints.items():
            if is_string_object(endpoint) and isinstance(
                name := endpoint.get("field"), str
            ):
                yield target_key, name
