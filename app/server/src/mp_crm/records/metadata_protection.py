"""Trusted metadata ownership used when repairing editable resource files."""

from __future__ import annotations

import json
from copy import deepcopy
from dataclasses import dataclass
from typing import TYPE_CHECKING

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.crm_task_root import SCHEDULE_DRIVERS
from mp_crm.records.errors import fail_definition
from mp_crm.records.field_catalogue import (
    ENVELOPE_KEYS,
    envelope_field_sources,
    is_envelope_source,
)
from mp_crm.records.field_settings import (
    EDITABLE_FIELD_PATHS,
    ENVELOPE_EDITABLE_PATHS,
    changed_property,
    normalized_field_settings,
    protected_field_settings,
)
from mp_crm.relations.definitions import parse_relations

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.records.models import ObjectDefinition

# The sample contact schema is intentionally user-owned after installation.
USER_OWNED_FACTORY_OBJECTS = frozenset({"Contact"})
MIGRATION_OWNED_OBJECTS = frozenset({"Group", "Role"})


@dataclass(frozen=True, slots=True)
class ResourceProtection:
    allowed_paths: tuple[str, ...] = EDITABLE_FIELD_PATHS
    visible: bool = True
    editor: bool = True

    archive: bool = False
    delete: bool = False
    override: bool = True

    def editable_paths(self, source: object) -> tuple[str, ...]:
        paths = self.allowed_paths if self.override else ()
        if self.archive or (self.delete and _mapping(source).get("deleted") is True):
            paths += ("archived",)
        return paths + (("deleted",) if self.delete else ())

    def descriptor(self) -> dict[str, object]:
        return {
            "allowedPaths": list(self.allowed_paths) if self.override else [],
            "visible": self.visible,
            "editor": self.editor,
            "archive": self.archive,
            "delete": self.delete,
            "override": self.override,
        }


PARTIAL = ResourceProtection()
ENVELOPE = ResourceProtection(ENVELOPE_EDITABLE_PATHS)
HIDDEN = ResourceProtection((), visible=False, editor=False)


def _mapping(value: object) -> dict[str, object]:
    return value if is_string_object(value) else {}


def declared_field_policy(source: object) -> ResourceProtection:
    return _declared_policy(source, PARTIAL, EDITABLE_FIELD_PATHS)


def _declared_policy(
    source: object, default: ResourceProtection, supported: tuple[str, ...]
) -> ResourceProtection:
    """Read an optional restriction from the trusted field declaration."""
    declaration = _mapping(source).get("metadataProtection")
    if declaration is None:
        return default
    if not is_string_object(declaration) or declaration.keys() - {
        "visible",
        "editor",
        "allowedPaths",
        "archive",
        "delete",
        "override",
    }:
        fail_definition("Invalid metadataProtection declaration")
    paths = declaration.get("allowedPaths", list(default.allowed_paths))
    if not is_object_array(paths) or any(
        not isinstance(path, str) or path not in supported for path in paths
    ):
        fail_definition("Invalid metadataProtection.allowedPaths")

    def flag(name: str, *, default: bool) -> bool:
        value = declaration.get(name, default)
        if not isinstance(value, bool):
            fail_definition(f"metadataProtection.{name} must be boolean")
        return value

    return ResourceProtection(
        tuple(str(path) for path in paths),
        visible=flag("visible", default=default.visible),
        editor=flag("editor", default=default.editor),
        archive=flag("archive", default=False),
        delete=flag("delete", default=False),
        override=flag("override", default=True),
    )


def _entities(bundle: dict[str, object]) -> dict[str, dict[str, object]]:
    items = bundle.get("entities")
    if not is_object_array(items):
        fail_definition("Metadata repair requires an entity collection")
    result: dict[str, dict[str, object]] = {}
    for item in items:
        if not is_string_object(item) or not isinstance(key := item.get("key"), str):
            fail_definition("Metadata repair requires a stable object key")
        if key in result:
            fail_definition("Metadata source contains duplicate object keys")
        result[key] = item
    return result


def _schedule_fields(ui: dict[str, object], group: dict[str, object]) -> set[str]:
    result: set[str] = set()
    if group.get("managed") is True:
        mapping = _mapping(group.get("mapping"))
        for role, _, _kind in SCHEDULE_DRIVERS:
            if isinstance(driver := mapping.get(role), str):
                result.add(driver)
    if group.get("deadlineManaged") is True and isinstance(
        deadline := ui.get("taskDeadlineField"), str
    ):
        result.add(deadline)
    return result


def _field_policies(document: dict[str, object]) -> dict[str, ResourceProtection]:
    policies: dict[str, ResourceProtection] = {}
    fields = _mapping(document.get("fields"))
    ui = _mapping(document.get("ui"))
    group = _mapping(ui.get("schedule"))
    policies.update(dict.fromkeys(_schedule_fields(ui, group), PARTIAL))
    for field_key, field in fields.items():
        raw = _mapping(field)
        if _mapping(raw.get("config")).get("pipelineRole") is not None:
            policies[field_key] = PARTIAL
        if raw.get("type") == "image" or "workflowService" in raw:
            policies[field_key] = HIDDEN
    return policies


def generated_field_policies(
    documents: dict[str, dict[str, object]],
) -> dict[str, dict[str, ResourceProtection]]:
    """Resolve generated field names from their capability owners."""
    policies = {key: _field_policies(document) for key, document in documents.items()}
    for key, document in documents.items():
        for relation in parse_relations(document.get("relations", {}), key):
            if relation.shared_tags or relation.task_contexts:
                policies[key][relation.source_field] = PARTIAL
            if relation.task_contexts:
                for endpoint in relation.target_endpoints:
                    if endpoint.object_key in policies:
                        policies[endpoint.object_key][endpoint.field] = PARTIAL
    return policies


def _copy_path(target: dict[str, object], source: dict[str, object], path: str) -> None:
    head, _, tail = path.partition(".")
    if tail:
        original = _mapping(target.get(head)).copy()
        _copy_path(original, _mapping(source.get(head)), tail)
        if original:
            target[head] = original
        else:
            target.pop(head, None)
    elif head in source:
        target[head] = deepcopy(source[head])
    else:
        target.pop(head, None)


def _restore(
    source: object, candidate: object, editable: tuple[str, ...]
) -> dict[str, object]:
    restored = deepcopy(_mapping(source))
    if is_string_object(candidate):
        for path in editable:
            _copy_path(restored, candidate, path)
    return restored


def _repair_fields(
    document: dict[str, object],
    shipped: dict[str, object],
    previous: dict[str, object],
    generated: dict[str, ResourceProtection],
) -> None:
    fields = document.setdefault("fields", {})
    if not is_string_object(fields):
        fail_definition("Object fields must be an object")
    factory = _mapping(shipped.get("fields"))
    installed = _mapping(previous.get("fields"))
    for key in factory.keys() | generated.keys():
        original = factory.get(key, installed.get(key))
        if is_string_object(original):
            policy = generated.get(key, declared_field_policy(original))
            if key not in fields and policy.delete:
                continue
            fields[key] = _restore(
                original, fields.get(key), policy.editable_paths(fields.get(key))
            )
    for key, original in installed.items():
        if key in factory:
            continue
        proposed = fields.get(key)
        if (
            is_string_object(proposed)
            and is_string_object(original)
            and "type" in original
        ):
            proposed["type"] = original["type"]
    _repair_envelope_fields(fields, factory | installed)
    _remove_field_policy_overrides(fields, factory)


def _repair_envelope_fields(
    fields: dict[str, object], previous: dict[str, object]
) -> None:
    for key, defaults in envelope_field_sources().items():
        if key not in fields:
            continue
        trusted = previous.get(key)
        if trusted is not None and not is_envelope_source(key, trusted):
            if (
                is_string_object(raw := fields[key])
                and raw.get("storage") == "envelope"
            ):
                _copy_path(raw, _mapping(trusted), "storage")
        else:
            fields[key] = _restore(defaults, fields[key], ENVELOPE.allowed_paths)


def _remove_field_policy_overrides(
    fields: dict[str, object], factory: dict[str, object]
) -> None:
    for key, raw in fields.items():
        if is_string_object(raw):
            raw.pop("protection", None)
            _copy_path(raw, _mapping(factory.get(key)), "metadataProtection")


_EDITABLE_OBJECT_PATHS = ("feedEnabled", "ui.recordOpening")
_EDITABLE_VIEW_PATHS = (
    "ui.recordViews.table.coloring",
    "ui.recordViews.kanban.columnOptions",
    "ui.recordViews.kanban.aggregate",
    "ui.recordViews.kanban.colorField",
    "ui.recordViews.kanban.coloring",
    "ui.recordViews.calendar.cardFields",
    "ui.recordViews.calendar.colorField",
    "ui.recordViews.calendar.coloring",
)


def object_policy(source: dict[str, object]) -> ResourceProtection:
    paths = _EDITABLE_OBJECT_PATHS
    if source.get("serviceManaged"):
        paths += _EDITABLE_VIEW_PATHS
    return _declared_policy(
        source,
        ResourceProtection(paths, visible=not bool(source.get("serviceManaged"))),
        _EDITABLE_OBJECT_PATHS
        + _EDITABLE_VIEW_PATHS
        + (
            "ui.icon",
            "ui.color",
            "ui.navigation.visible",
            "ui.tasksEnabled",
            "ui.bookingEnabled",
            "titleField",
            "access",
            "ui.recordViews",
        ),
    )


def relation_policy(source: object) -> ResourceProtection:
    return _declared_policy(
        source,
        ResourceProtection((), editor=False),
        ("allowedTargets", "inverseGeneration"),
    )


def restore_resource(
    source: dict[str, object],
    candidate: dict[str, object],
    policy: ResourceProtection,
) -> dict[str, object]:
    return _restore(source, candidate, policy.editable_paths(candidate))


def omit_declared_overrides(
    document: dict[str, object], factory: dict[str, object]
) -> None:
    """Remove explicitly editable paths from a private ownership-comparison copy."""
    if "metadataProtection" in factory:
        for path in object_policy(factory).editable_paths(document):
            _copy_path(document, {}, path)
    for prop, policy in (
        ("relations", relation_policy),
        ("fields", declared_field_policy),
    ):
        for key, raw in _mapping(document.get(prop)).items():
            shipped = _mapping(_mapping(factory.get(prop)).get(key))
            if is_string_object(raw) and "metadataProtection" in shipped:
                for path in policy(shipped).editable_paths(raw):
                    _copy_path(raw, {}, path)


def omit_allowed_removals(
    original: dict[str, dict[str, object]],
    candidate: dict[str, dict[str, object]],
    factory: dict[str, dict[str, object]],
) -> None:
    for key, base in factory.items():
        if key not in original:
            continue
        if key not in candidate:
            if object_policy(base).delete:
                del original[key]
            continue
        for prop, policy in (
            ("fields", declared_field_policy),
            ("relations", relation_policy),
        ):
            current = _mapping(original[key].get(prop))
            proposed = _mapping(candidate[key].get(prop))
            for name, raw in _mapping(base.get(prop)).items():
                if name not in proposed and policy(raw).delete:
                    current.pop(name, None)


def _repair_object(document: dict[str, object], base: dict[str, object]) -> None:
    collections = ("fields", "relations", "indexes")
    allowed = object_policy(base).editable_paths(document)
    repaired = _restore(base, document, allowed + collections)
    required_indexes = base.get("indexes")
    if is_object_array(required_indexes):
        indexed = {
            str(item.get("key")): item
            for item in required_indexes
            if is_string_object(item)
        }
        candidate = document.get("indexes", [])
        if not is_object_array(candidate):
            fail_definition("Object indexes must be an array")
        additional = [
            index
            for index in candidate
            if is_string_object(index) and index.get("key") not in indexed
        ]
        repaired["indexes"] = [*indexed.values(), *additional]
    document.clear()
    document.update(repaired)


def _restore_schedule_ownership(
    document: dict[str, object], installed: dict[str, object]
) -> None:
    ui = _mapping(installed.get("ui"))
    group = _mapping(ui.get("schedule"))
    if not _schedule_fields(ui, group):
        return
    candidate_ui = document.setdefault("ui", {})
    if not is_string_object(candidate_ui):
        fail_definition("Object UI must be an object")
    candidate_group = candidate_ui.setdefault("schedule", deepcopy(group))
    if not is_string_object(candidate_group):
        fail_definition("Object schedule must be an object")
    # A real remapping can release generated drivers. Removing only the ownership
    # marker while retaining their mappings must not unlock existing fields.
    current_mapping = _mapping(group.get("mapping"))
    proposed_mapping = _mapping(candidate_group.get("mapping"))
    if group.get("managed") is True and all(
        proposed_mapping.get(role) == current_mapping.get(role)
        for role, _, _ in SCHEDULE_DRIVERS
    ):
        candidate_group["managed"] = True
    if group.get("deadlineManaged") is True:
        candidate_ui["taskDeadlineField"] = ui["taskDeadlineField"]
        candidate_group["deadlineManaged"] = True


def _repair_relations(
    key: str,
    document: dict[str, object],
    installed: dict[str, object],
    base: dict[str, object],
) -> None:
    for raw in _mapping(document.get("relations")).values():
        if is_string_object(raw):
            raw.pop("metadataProtection", None)
            raw.pop("protection", None)
    for original in (installed, base):
        for relation in parse_relations(original.get("relations", {}), key):
            if original is not base and not (
                relation.shared_tags
                or relation.task_contexts
                or "metadataProtection"
                in _mapping(_mapping(original.get("relations")).get(relation.key))
            ):
                continue
            relations = document.setdefault("relations", {})
            if not is_string_object(relations):
                fail_definition("Object relations must be an object")
            raw = _mapping(original["relations"])[relation.key]
            policy = relation_policy(raw)
            if policy.delete and relation.key not in relations:
                continue
            editable = policy.editable_paths(relations.get(relation.key))
            if relation.task_contexts:
                editable += ("targetEndpoints",)
            restored = _restore(raw, relations.get(relation.key), editable)
            if relation.task_contexts:
                _keep_endpoints(restored, installed, relation.key)
            relations[relation.key] = restored


def _keep_endpoints(
    restored: dict[str, object], installed: dict[str, object], key: str
) -> None:
    previous = _mapping(_mapping(installed.get("relations")).get(key))
    endpoints = _mapping(previous.get("targetEndpoints"))
    if endpoints:
        restored["targetEndpoints"] = {
            **_mapping(restored.get("targetEndpoints")),
            **deepcopy(endpoints),
        }


def repair_metadata(
    candidate: dict[str, object],
    factory: dict[str, object],
    applied: dict[str, object] | None,
) -> dict[str, object]:
    """Correct protected source properties before parsing the candidate."""
    result = deepcopy(candidate)
    proposed = _entities(result)
    shipped = _entities(factory)
    previous = _entities(applied) if applied is not None else {}
    generated = generated_field_policies(previous)
    trusted_objects = shipped or {
        key: obj for key, obj in previous.items() if "metadataProtection" in obj
    }
    for key in sorted(
        trusted_objects.keys() - USER_OWNED_FACTORY_OBJECTS - proposed.keys()
    ):
        if not object_policy(trusted_objects[key]).delete:
            proposed[key] = deepcopy(previous.get(key, trusted_objects[key]))
    for key, document in proposed.items():
        base = shipped.get(key, {}) if key not in USER_OWNED_FACTORY_OBJECTS else {}
        installed = previous.get(key, {})
        for property_name in ("metadataProtection", "protection"):
            document.pop(property_name, None)
        # A standalone archive may only have its successful checkpoint. Embedded
        # declarations in that trusted source retain ownership across restarts.
        fallback = (
            {
                field_key: raw
                for field_key, raw in _mapping(installed.get("fields")).items()
                if is_string_object(raw) and "metadataProtection" in raw
            }
            if not shipped
            else {}
        )
        field_owner: dict[str, object] = base if not fallback else {"fields": fallback}
        _repair_fields(document, field_owner, installed, generated.get(key, {}))
        _restore_schedule_ownership(document, installed)
        _repair_relations(key, document, installed, base)
        if key in trusted_objects and key not in USER_OWNED_FACTORY_OBJECTS:
            _repair_object(document, trusted_objects[key])
    result["entities"] = list(proposed.values())
    return result


def _validate_owned_relations(
    before: ObjectDefinition, after: ObjectDefinition, surviving: set[str]
) -> None:
    proposed = {item.key: item for item in after.relations}
    for spec in before.relations:
        if not (spec.shared_tags or spec.task_contexts):
            continue
        actual = proposed.get(spec.key)
        if actual is None or (spec.shared_tags and actual != spec):
            fail_definition(
                f"Relation '{before.key}.{spec.key}' is managed by the application"
            )
        if spec.task_contexts:
            for endpoint in spec.target_endpoints:
                if (
                    endpoint.object_key in surviving
                    and endpoint not in actual.target_endpoints
                ):
                    fail_definition(
                        f"Relation '{before.key}.{spec.key}' "
                        "has a protected target endpoint"
                    )


def _validate_reserved_keys(
    candidate: Sequence[ObjectDefinition], before: dict[str, dict[str, object]]
) -> None:
    for item in candidate:
        installed = _mapping(before.get(item.key, {}).get("fields"))
        for field in item.fields:
            if field.key in ENVELOPE_KEYS and field.key not in installed:
                fail_definition(
                    f"Field '{item.key}.{field.key}' uses a reserved envelope key"
                )


def validate_generated_fields(
    current: Sequence[ObjectDefinition], candidate: Sequence[ObjectDefinition]
) -> None:
    """Reject structural edits to existing generated fields at authoring boundaries."""
    before = {item.key: _mapping(json.loads(item.snapshot)) for item in current}
    policies = generated_field_policies(before)
    proposed = {item.key: item for item in candidate}
    _validate_reserved_keys(candidate, before)
    for owner in current:
        entity = proposed.get(owner.key)
        if entity is None:
            continue
        _validate_owned_relations(owner, entity, set(proposed))
        after = _mapping(json.loads(entity.snapshot))
        schedule_check = (
            {"ui": deepcopy(after.get("ui"))} if "ui" in after else dict[str, object]()
        )
        _restore_schedule_ownership(schedule_check, before[owner.key])
        if schedule_check.get("ui") != after.get("ui"):
            fail_definition(
                f"Object '{owner.key}' generated schedule ownership cannot be replaced"
            )
        old_fields = _mapping(before[owner.key].get("fields"))
        new_fields = _mapping(after.get("fields"))
        for key, policy in policies[owner.key].items():
            old = _mapping(old_fields.get(key))
            new = _mapping(new_fields.get(key))
            if not old:
                continue
            allowed = policy.allowed_paths
            if _mapping(old.get("config")).get("pipelineRole") is not None:
                # The pipeline owner verifies its generated option set and defaults.
                allowed += ("config", "defaultValue")
            if old.get("type") == "image":
                # Image mode and its archive flag change through object appearance.
                allowed += ("config.mode", "archived")
            ui = _mapping(after.get("ui"))
            group = _mapping(ui.get("schedule"))
            if key in _schedule_fields(ui, group) and new.get(
                "archived", False
            ) == group.get("archived", False):
                allowed += ("archived",)
            old_field = next((f for f in owner.fields if f.key == key), None)
            new_field = next((f for f in entity.fields if f.key == key), None)
            left = _mapping(normalized_field_settings(old, old_field))
            right = _mapping(normalized_field_settings(new, new_field))
            change = changed_property(
                protected_field_settings(left, allowed_paths=allowed),
                protected_field_settings(right, allowed_paths=allowed),
            )
            if change:
                fail_definition(
                    f"Field '{owner.key}.{key}' property '{change}' "
                    "is managed by the application"
                )
