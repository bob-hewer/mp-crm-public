"""Protect factory definitions, including ordinary records shipped with the app."""

import json
from collections.abc import Sequence
from dataclasses import replace
from typing import cast

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.options.sources import catalogs_from_definitions
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import fail_definition
from mp_crm.records.factory_reconciliation import (
    FactoryReconciliation,
    reconcile_factory,
)
from mp_crm.records.field_catalogue import ENVELOPE_KEYS, is_envelope_source
from mp_crm.records.field_settings import (
    normalized_field_settings,
    protected_field_settings,
    require_protected_field,
)
from mp_crm.records.metadata_protection import (
    ENVELOPE,
    HIDDEN,
    MIGRATION_OWNED_OBJECTS,
    USER_OWNED_FACTORY_OBJECTS,
    declared_field_policy,
    generated_field_policies,
    object_policy,
    relation_policy,
    restore_resource,
)
from mp_crm.records.models import ObjectDefinition


class SystemCatalogue:
    """Protect shipped core definitions; allow additional ordinary fields."""

    def __init__(
        self,
        definitions: Sequence[ObjectDefinition] = (),
        *,
        protect_installed: bool = True,
    ) -> None:
        self._protect_installed = protect_installed
        self._definitions = {item.key: item for item in definitions}
        if len(self._definitions) != len(definitions):
            fail_definition("Duplicate system entity key")

    def definitions(self) -> tuple[ObjectDefinition, ...]:
        return tuple(self._definitions.values())

    def protected_keys(self) -> frozenset[str]:
        return frozenset(self._definitions) - USER_OWNED_FACTORY_OBJECTS

    def managed_factory_fields(self) -> dict[str, frozenset[str]]:
        return {
            item.key: frozenset(field.key for field in item.fields)
            for item in self._definitions.values()
            if item.service_managed
        }

    def field_settings_policy(
        self, current: Sequence[ObjectDefinition]
    ) -> dict[str, dict[str, dict[str, object]]]:
        generated = generated_field_policies(
            {item.key: json.loads(item.snapshot) for item in current}
        )
        result = {
            "*": {key: ENVELOPE.descriptor() for key in ENVELOPE_KEYS}
            | {"type:image": HIDDEN.descriptor()}
        }
        for definition in current:
            base = self._definitions.get(definition.key)
            policies = (
                {
                    key: declared_field_policy(raw)
                    for key, raw in cast(
                        "dict[str, object]", json.loads(base.snapshot)["fields"]
                    ).items()
                }
                if base is not None and base.key in self.protected_keys()
                else {}
            )
            policies.update(generated.get(definition.key, {}))
            if policies:
                result[definition.key] = {
                    key: policy.descriptor() for key, policy in policies.items()
                }
        return result

    def protected_relations(
        self, current: Sequence[ObjectDefinition]
    ) -> dict[str, list[str]]:
        result: dict[str, list[str]] = {}
        for definition in current:
            base = self._definitions.get(definition.key)
            keys = (
                {relation.key for relation in base.relations}
                if base and definition.key in self.protected_keys()
                else set[str]()
            )
            keys.update(
                relation.key
                for relation in definition.relations
                if relation.task_contexts or relation.shared_tags
            )
            if keys:
                result[definition.key] = sorted(keys)
        return result

    def object_settings_policy(self) -> dict[str, dict[str, object]]:
        return {
            key: object_policy(json.loads(self._definitions[key].snapshot)).descriptor()
            for key in self.protected_keys()
        }

    def relation_settings_policy(
        self, current: Sequence[ObjectDefinition]
    ) -> dict[str, dict[str, dict[str, object]]]:
        result: dict[str, dict[str, dict[str, object]]] = {}
        for owner, keys in self.protected_relations(current).items():
            base = self._definitions.get(owner)
            sources = (
                cast(
                    "dict[str, object]", json.loads(base.snapshot).get("relations", {})
                )
                if base
                else {}
            )
            result[owner] = {
                key: relation_policy(sources.get(key)).descriptor() for key in keys
            }
        return result

    def protected_removals(self) -> frozenset[str]:
        return frozenset(
            key
            for key, policy in self.object_settings_policy().items()
            if not policy["delete"]
        )

    def require_lifecycle(
        self,
        current: Sequence[ObjectDefinition],
        object_key: str,
        kind: str,
        key: str,
        *,
        operation: str = "archive",
    ) -> None:
        if kind == "object":
            policy = self.object_settings_policy().get(object_key)
        elif kind == "relation":
            policy = self.relation_settings_policy(current).get(object_key, {}).get(key)
        else:
            policies = self.field_settings_policy(current)
            definition = next(
                (item for item in current if item.key == object_key), None
            )
            ordinary = definition is not None and any(
                field.key == key for field in definition.fields
            )
            policy = policies.get(object_key, {}).get(key)
            if policy is None and key in ENVELOPE_KEYS and not ordinary:
                policy = policies["*"][key]
        action = "delete" if operation in {"soft", "hard"} else "archive"
        protected = policy is not None and not policy[action]
        if protected:
            fail_definition(
                f"{kind.capitalize()} '{object_key}.{key}' "
                "is managed by the application"
            )

    def add_missing_fields(self, current: ObjectDefinition) -> ObjectDefinition:
        """Add shipped optional fields, preserving the complete installed source."""
        if current.key not in self.protected_keys():
            return current
        return self._adopt_shipped_fields(current)

    def _adopt_shipped_fields(self, current: ObjectDefinition) -> ObjectDefinition:
        base = self._definitions[current.key]
        source = cast("dict[str, object]", json.loads(current.snapshot))
        fields = cast("dict[str, object]", source["fields"])
        shipped = cast("dict[str, object]", json.loads(base.snapshot))
        for field in base.fields:
            shipped_field = cast("dict[str, object]", shipped["fields"])[field.key]
            if is_string_object(shipped_field) and (
                (
                    not field.required
                    and fields.get(field.key) == {**shipped_field, "required": True}
                )
                or (
                    field.editability == "read_only"
                    and fields.get(field.key)
                    == {
                        key: value
                        for key, value in shipped_field.items()
                        if key != "editability"
                    }
                )
            ):
                # Apply only the exact prior shipped definition.
                fields[field.key] = shipped_field
            if field.key not in fields:
                if field.required and not field.has_default:
                    fail_definition(
                        "Required system fields need an explicit data migration"
                    )
                fields[field.key] = shipped_field
        indexes = source.setdefault("indexes", [])
        shipped_indexes = shipped.get("indexes", [])
        if not is_object_array(indexes) or not is_object_array(shipped_indexes):
            fail_definition("Invalid system indexes")
        installed_indexes = {index.key: index for index in current.indexes}
        required_indexes = {index.key: index for index in base.indexes}
        for index in shipped_indexes:
            if not is_string_object(index):
                fail_definition("Invalid shipped system index")
            key = str(index["key"])
            if key in installed_indexes:
                if installed_indexes[key] != required_indexes[key]:
                    fail_definition(
                        "Installed system index conflicts with shipped index"
                    )
            else:
                indexes.append(index)
        result = parse_definition(
            source, option_catalogs=catalogs_from_definitions((current,))
        )
        self.validate(result)
        installed = {field.key: field.id for field in current.fields}
        return replace(
            result,
            id=current.id,
            fields=tuple(
                replace(field, id=installed.get(field.key, field.id))
                for field in result.fields
            ),
        )

    def reconcile_factory(
        self,
        current: Sequence[ObjectDefinition],
        previous: Sequence[ObjectDefinition],
        retired: Sequence[ObjectDefinition] = (),
    ) -> FactoryReconciliation:
        return reconcile_factory(self.definitions(), current, previous, retired)

    def validate(
        self,
        candidate: ObjectDefinition,
        *,
        current: ObjectDefinition | None = None,
        inverse_fields: frozenset[str] = frozenset(),
    ) -> None:
        base = self._definitions.get(candidate.key)
        trusted = (
            cast("dict[str, object]", json.loads(base.snapshot))
            if base and candidate.key in self.protected_keys()
            else {}
        )
        proposed = cast("dict[str, object]", json.loads(candidate.snapshot))
        _require_trusted_declaration(candidate.key, proposed, trusted)
        trusted_relations = cast("dict[str, object]", trusted.get("relations", {}))
        for name, relation in cast(
            "dict[str, object]", proposed.get("relations", {})
        ).items():
            _require_trusted_declaration(
                f"{candidate.key}.{name}", relation, trusted_relations.get(name)
            )
        trusted_fields = (
            cast("dict[str, object]", json.loads(base.snapshot)["fields"])
            if base is not None and candidate.key in self.protected_keys()
            else {}
        )
        for key, raw in cast(
            "dict[str, object]", json.loads(candidate.snapshot)["fields"]
        ).items():
            trusted_field = trusted_fields.get(key)
            if (
                is_string_object(raw)
                and "metadataProtection" in raw
                and (
                    not is_string_object(trusted_field)
                    or raw["metadataProtection"]
                    != trusted_field.get("metadataProtection")
                )
            ):
                fail_definition(
                    f"Metadata protection for '{candidate.key}.{key}' is factory-owned"
                )
        if base is None or candidate.key not in self.protected_keys():
            if candidate.persistence == "system":
                if (
                    current is not None
                    and current.archived
                    and current.snapshot == candidate.snapshot
                ):
                    return
                fail_definition("Unregistered system entity")
            return
        self._validate_core(
            base,
            candidate,
            current if self._protect_installed else None,
            inverse_fields,
        )

    @staticmethod
    def _validate_core(
        base: ObjectDefinition,
        candidate: ObjectDefinition,
        current: ObjectDefinition | None,
        inverse_fields: frozenset[str],
    ) -> None:
        source = cast("dict[str, object]", json.loads(base.snapshot))
        proposed = cast("dict[str, object]", json.loads(candidate.snapshot))
        installed = (
            cast("dict[str, object]", json.loads(current.snapshot))
            if current is not None
            else None
        )
        original_fields = cast("dict[str, object]", source.pop("fields"))
        trusted_policies = {
            key: declared_field_policy(value) for key, value in original_fields.items()
        }
        candidate_fields = cast("dict[str, object]", proposed.pop("fields"))
        if installed is not None:
            installed_fields = cast("dict[str, object]", installed.pop("fields"))
            # Factory reconciliation may preserve installed property overrides and
            # retire old built-ins. Ordinary publication can only retain them.
            original_fields = {
                key: installed_fields.get(key, value)
                for key, value in original_fields.items()
            } | {
                key: value
                for key, value in installed_fields.items()
                if key not in original_fields
                and is_string_object(value)
                and value.get("archived") is True
                and value.get("editability") == "read_only"
            }
            source = installed
        if base.key in MIGRATION_OWNED_OBJECTS and {
            field.key for field in candidate.fields
        } != {
            key
            for key, value in original_fields.items()
            if not is_envelope_source(key, value)
        } | set(inverse_fields):
            fail_definition(
                "Group and Role schema fields are maintained by deployment migrations"
            )
        source.pop("indexes", None)
        proposed.pop("indexes", None)
        # An index list's order and omitted default method do not change schema.
        # Compare validated definitions by key; index column order still matters.
        current_indexes = (
            {index.key: index for index in current.indexes}
            if current is not None
            else {}
        )
        required_indexes = {
            index.key: current_indexes.get(index.key, index) for index in base.indexes
        }
        proposed_indexes = {index.key: index for index in candidate.indexes}
        if base.key in MIGRATION_OWNED_OBJECTS and proposed_indexes != required_indexes:
            fail_definition(
                "Group and Role indexes are maintained by deployment migrations"
            )
        if any(
            proposed_indexes.get(key) != index
            for key, index in required_indexes.items()
        ):
            fail_definition("System indexes cannot be removed or replaced")
        _validate_properties(base, source, proposed)
        previous = {field.key: field for field in (current or base).fields}
        proposed_fields = {field.key: field for field in candidate.fields}
        for key, definition in original_fields.items():
            if is_envelope_source(key, definition):
                continue
            policy = trusted_policies.get(key, declared_field_policy(definition))
            if key not in candidate_fields and policy.delete:
                continue
            require_protected_field(
                base.key,
                key,
                normalized_field_settings(definition, previous.get(key)),
                normalized_field_settings(
                    candidate_fields.get(key), proposed_fields.get(key)
                ),
                allowed_paths=policy.editable_paths(candidate_fields.get(key)),
            )
        for field in candidate.fields:
            if field.key not in original_fields and field.editability != "editable":
                fail_definition("System extensions must be ordinary editable fields")


def omit_editable_view_settings(
    document: dict[str, object], *, record_views: bool = True
) -> None:
    """Remove presentation settings from a private copy used for ownership checks."""
    ui = document.get("ui")
    if not is_string_object(ui):
        return
    ui.pop("recordOpening", None)
    views = ui.get("recordViews")
    if not record_views or not is_string_object(views):
        if not ui:
            del document["ui"]
        return
    for kind, keys in (
        ("table", ("coloring",)),
        ("kanban", ("columnOptions", "aggregate", "colorField", "coloring")),
        ("calendar", ("cardFields", "colorField", "coloring")),
    ):
        view = views.get(kind)
        if not is_string_object(view):
            continue
        for key in keys:
            view.pop(key, None)
        if kind == "table" and view == {"enabled": True}:
            del views[kind]
    if not views:
        del ui["recordViews"]
    if not ui:
        del document["ui"]


def omit_editable_field_settings(
    document: dict[str, object], definition: ObjectDefinition
) -> None:
    fields = document.get("fields")
    if not is_string_object(fields):
        return
    declared = {field.key: field for field in definition.fields}
    for key in tuple(fields):
        if is_envelope_source(key, fields[key]):
            del fields[key]
        elif is_string_object(field := fields[key]):
            normalized = normalized_field_settings(field, declared.get(key))
            if is_string_object(normalized):
                fields[key] = protected_field_settings(normalized)


def _require_trusted_declaration(key: str, candidate: object, factory: object) -> None:
    if (
        is_string_object(candidate)
        and "metadataProtection" in candidate
        and (
            not is_string_object(factory)
            or candidate["metadataProtection"] != factory.get("metadataProtection")
        )
    ):
        fail_definition(f"Metadata protection for '{key}' is factory-owned")


def _validate_properties(
    base: ObjectDefinition, source: dict[str, object], proposed: dict[str, object]
) -> None:
    shipped = cast("dict[str, object]", json.loads(base.snapshot))
    original = cast("dict[str, dict[str, object]]", source.pop("relations", {}))
    candidate = cast("dict[str, dict[str, object]]", proposed.pop("relations", {}))
    factory_keys = {spec.key for spec in base.relations}
    if base.persistence != "physical" and (
        {k: v for k, v in original.items() if k not in factory_keys}
        != {k: v for k, v in candidate.items() if k not in factory_keys}
    ):
        fail_definition("Factory relations cannot be removed or replaced")
    for spec in base.relations:
        before = original.get(spec.key, {})
        after = candidate.get(spec.key)
        policy = relation_policy(before)
        if after is None:
            if policy.delete:
                continue
            fail_definition("Factory relations cannot be removed or replaced")
        if spec.task_contexts:
            before.pop("targetEndpoints", None)
            after.pop("targetEndpoints", None)
        if restore_resource(before, after, policy) != after:
            fail_definition("Factory relations cannot be removed or replaced")
    if "metadataProtection" in shipped:
        source = restore_resource(source, proposed, object_policy(shipped))
    else:
        source.pop("feedEnabled", None)
        proposed.pop("feedEnabled", None)
        omit_editable_view_settings(source, record_views=base.service_managed)
        omit_editable_view_settings(proposed, record_views=base.service_managed)
    if source != proposed:
        fail_definition("System entity properties cannot be replaced")
