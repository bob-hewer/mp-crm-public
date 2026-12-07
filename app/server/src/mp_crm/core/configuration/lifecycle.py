"""Metadata lifecycle transforms; storage changes use normal atomic publication."""

from dataclasses import dataclass
from typing import Literal, NoReturn, cast

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import ConfigurationInvalidError
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.records.polymorphic_inverses import incoming_polymorphic_fields


@dataclass(frozen=True, slots=True)
class LifecycleCommand:
    object_key: str
    kind: Literal["object", "field", "relation"]
    key: str
    operation: Literal["archive", "restore", "soft", "hard"]
    expected_revision: str
    confirmation: str = ""


def _mapping(value: object) -> dict[str, object]:
    if not is_string_object(value):
        _fail("Invalid metadata document")
    return value


def _inverse_fields(relation: dict[str, object]) -> tuple[tuple[str, str], ...]:
    result: list[tuple[str, str]] = []
    target, field = relation.get("target"), relation.get("targetField")
    if isinstance(target, str) and isinstance(field, str):
        result.append((target, field))
    for target, endpoint in _mapping(relation.get("targetEndpoints", {})).items():
        field = _mapping(endpoint).get("field")
        if not isinstance(field, str):
            _fail("Invalid inverse endpoint field")
        result.append((target, field))
    return tuple(result)


def _state(document: dict[str, object], command: LifecycleCommand) -> None:
    if command.operation == "restore" and document.get("deleted"):
        _fail("Deleted metadata can only be recreated by key")
    document["archived"] = command.operation != "restore"
    if command.operation == "soft":
        document["deleted"] = True


def _remove_layout_fields(value: object, keys: set[str]) -> object:
    if isinstance(value, list):
        return [
            _remove_layout_fields(item, keys)
            for item in cast("list[object]", value)
            if not (
                is_string_object(item)
                and isinstance(field := item.get("field"), str)
                and field in keys
                and item.get("kind") in {"field", "relation"}
            )
        ]
    if is_string_object(value):
        result = dict(_mapping(value))
        for key, child in result.items():
            if key == "taskFieldScopes" and is_string_object(child):
                result[key] = {
                    name: scope
                    for name, scope in _mapping(child).items()
                    if name not in keys
                }
            elif key in {"fields", "sidebar"} and isinstance(child, list):
                result[key] = [
                    item for item in cast("list[object]", child) if item not in keys
                ]
            else:
                result[key] = _remove_layout_fields(child, keys)
        return result
    return value


def remove_field_resources(
    value: dict[str, object], removed_fields: dict[str, set[str]]
) -> None:
    for layout in cast("list[dict[str, object]]", value["layouts"]):
        keys = removed_fields.get(str(layout["entity"]))
        if keys:
            layout.update(_mapping(_remove_layout_fields(layout, keys)))
    for locale in _mapping(value["translations"]).values():
        translated = _mapping(_mapping(locale)["entities"])
        for owner_key, keys in removed_fields.items():
            entry = translated.get(owner_key)
            if entry is not None:
                fields = _mapping(_mapping(entry)["fields"])
                for key in keys:
                    fields.pop(key, None)


class LifecycleTransform:
    def __init__(self, bundle: ConfigurationBundle, command: LifecycleCommand) -> None:
        self.value = bundle.payload()
        self.entities = cast("list[dict[str, object]]", self.value["entities"])
        self.by_key = {str(item["key"]): item for item in self.entities}
        self.command = command
        self.removed_fields: dict[str, set[str]] = {}
        self.incoming = incoming_polymorphic_fields(bundle.definitions)
        entity = self.by_key.get(command.object_key)
        if entity is None:
            _fail("Unknown entity")
        inverse_field = command.kind == "field" and command.key in self.incoming.get(
            command.object_key, frozenset()
        )
        if entity.get("serviceManaged") and not inverse_field:
            _fail("Service object settings are managed by the application")
        if entity.get("persistence") == "system" and not (
            (command.object_key == "User" and command.kind == "field") or inverse_field
        ):
            _fail("System metadata cannot be removed")
        if command.operation == "hard" and command.confirmation != command.key:
            _fail("Type the exact metadata key to confirm permanent deletion")
        if command.kind == "object" and command.key != command.object_key:
            _fail("Object key does not match the target")
        self.entity = entity

    def field_state(self, owner_key: str, key: str) -> None:
        owner = self.by_key[owner_key]
        inverse_field = key in self.incoming.get(owner_key, frozenset())
        if owner.get("serviceManaged") and not inverse_field:
            _fail("Service object fields are managed by the application")
        if (
            owner.get("persistence") == "system"
            and owner_key != "User"
            and not inverse_field
        ):
            _fail("System metadata cannot be removed")
        fields = _mapping(owner["fields"])
        field = fields.get(key)
        if field is None:
            _fail("Unknown field")
        if (
            key == owner["titleField"]
            or key in _mapping(owner.get("access", {})).values()
        ):
            _fail("Change the title/access mapping before removing this field")
        if _mapping(field).get("type") == "image":
            _fail("Use the object image setting; the service field cannot be removed")
        if self.command.operation == "hard":
            del fields[key]
            self.removed_fields.setdefault(owner_key, set()).add(key)
        else:
            _state(_mapping(field), self.command)
        if self.command.operation != "restore" and "indexes" in owner:
            owner["indexes"] = [
                item
                for item in cast("list[dict[str, object]]", owner.get("indexes", []))
                if key not in cast("list[str]", item["fields"])
            ]

    def relation_state(
        self, source_key: str, key: str, relation: dict[str, object]
    ) -> None:
        if self.by_key[source_key].get("serviceManaged"):
            _fail("The source relation is managed by the application")
        # The deleted object's own fields vanish together; other endpoints are explicit.
        if self.command.kind != "object" or source_key != self.command.object_key:
            self.field_state(source_key, str(relation["sourceField"]))
        for target, inverse in _inverse_fields(relation):
            if self.command.kind != "object" or target != self.command.object_key:
                self.field_state(target, inverse)
        if self.command.operation == "hard":
            del _mapping(self.by_key[source_key].get("relations", {}))[key]
        else:
            _state(relation, self.command)

    def matches(self, source_key: str, key: str, relation: dict[str, object]) -> bool:
        command = self.command
        if command.kind == "relation":
            return source_key == command.object_key and key == command.key
        if command.kind == "field":
            return (
                source_key == command.object_key
                and relation["sourceField"] == command.key
            ) or any(
                target == command.object_key and field == command.key
                for target, field in _inverse_fields(relation)
            )
        if command.operation != "hard":
            return False
        if (
            command.object_key in cast("list[str]", relation.get("allowedTargets", []))
            and source_key != command.object_key
        ):
            _fail("Remove the polymorphic relation before deleting its target object")
        return (
            source_key == command.object_key
            or relation.get("target") == command.object_key
        )

    def object_state(self) -> None:
        command = self.command
        if command.operation != "hard":
            _state(self.entity, command)
            return
        self.value["entities"] = [
            item for item in self.entities if item["key"] != command.object_key
        ]
        # A deleted CRM object leaves the factory's dynamic target set. Remove
        # only its description; the managed relation and surviving keys remain.
        for source in self.entities:
            for raw in _mapping(source.get("relations", {})).values():
                relation = _mapping(raw)
                if relation.get("taskContexts") is True:
                    _mapping(relation.get("targetEndpoints", {})).pop(
                        command.object_key, None
                    )
        self.value["layouts"] = [
            item
            for item in cast("list[dict[str, object]]", self.value["layouts"])
            if item["entity"] != command.object_key
        ]
        if self.value["navigation"] is not None:
            self.value["navigation"] = [
                item
                for item in cast("list[dict[str, object]]", self.value["navigation"])
                if item.get("objectKey") != command.object_key
            ]

    def resources(self) -> None:
        remove_field_resources(self.value, self.removed_fields)
        if self.command.kind == "object" and self.command.operation == "hard":
            for locale in _mapping(self.value["translations"]).values():
                translated = _mapping(_mapping(locale)["entities"])
                translated.pop(self.command.object_key, None)

    def apply(self) -> ConfigurationBundle:
        matched = False
        for source_key, source in self.by_key.items():
            for key, raw in list(_mapping(source.get("relations", {})).items()):
                relation = _mapping(raw)
                if self.matches(source_key, key, relation):
                    self.relation_state(source_key, key, relation)
                    matched = True
        command = self.command
        if command.kind == "field" and not matched:
            self.field_state(command.object_key, command.key)
        elif command.kind == "relation" and not matched:
            _fail("Unknown relation")
        elif command.kind == "object":
            self.object_state()
        self.resources()
        return ConfigurationBundle.parse(self.value)


def lifecycle_bundle(
    bundle: ConfigurationBundle, command: LifecycleCommand
) -> ConfigurationBundle:
    return LifecycleTransform(bundle, command).apply()


def _fail(message: str) -> NoReturn:
    raise ConfigurationInvalidError(message)
