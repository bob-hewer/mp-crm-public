"""Pure catalog parsing and source binding, without authorization or conditions."""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal, cast
from uuid import UUID

from pydantic import TypeAdapter, ValidationError

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.options.models import MAX_CATALOGS, Catalog
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from mp_crm.records.models import FieldDefinition, ObjectDefinition


@dataclass(frozen=True, slots=True)
class OptionItem:
    id: UUID | None
    key: str
    label: str
    order: int
    active: bool
    color: str
    icon: str | None = None
    description: str | None = None

    def payload(self) -> dict[str, object]:
        return {
            "key": self.key,
            "label": self.label,
            "order": self.order,
            "active": self.active,
            "color": self.color,
            **({"id": str(self.id)} if self.id is not None else {}),
            **({"icon": self.icon} if self.icon is not None else {}),
            **(
                {"description": self.description}
                if self.description is not None
                else {}
            ),
        }


@dataclass(frozen=True, slots=True)
class OptionSourceSnapshot:
    kind: Literal["local", "catalog"]
    identity: str
    revision: str
    items: tuple[OptionItem, ...]
    owner: dict[str, str] | None = None
    source_json: str | None = None


def parse_catalogs(raw: object) -> tuple[Catalog, ...]:
    try:
        catalogs = TypeAdapter(tuple[Catalog, ...]).validate_python(raw)
    except ValidationError as error:
        fail_definition(f"Invalid option catalogs: {error}")
    if (
        len(catalogs) > MAX_CATALOGS
        or len({item.id for item in catalogs}) != len(catalogs)
        or len({item.key for item in catalogs}) != len(catalogs)
    ):
        fail_definition("Catalogs require bounded unique identities and keys")
    item_ids = [item.id for catalog in catalogs for item in catalog.items]
    if len(set(item_ids)) != len(item_ids):
        fail_definition("Catalog item identities must be globally unique")
    return tuple(sorted(catalogs, key=lambda item: (item.key, str(item.id))))


def catalog_payload(catalogs: tuple[Catalog, ...]) -> list[dict[str, object]]:
    return [
        cast(
            "dict[str, object]",
            item.model_dump(mode="json", by_alias=True, exclude_none=True)
            | {
                "items": [
                    option.model_dump(mode="json", by_alias=True, exclude_none=True)
                    for option in sorted(
                        item.items, key=lambda entry: (entry.order, entry.key)
                    )
                ]
            },
        )
        for item in sorted(catalogs, key=lambda entry: (entry.key, str(entry.id)))
    ]


def catalogs_from_definitions(
    definitions: Sequence[ObjectDefinition],
) -> tuple[Catalog, ...]:
    sources: dict[str, object] = {}
    for definition in definitions:
        for field in definition.fields:
            source = field.option_source
            if source is not None and source.source_json is not None:
                payload = json.loads(source.source_json)
                if source.identity in sources and sources[source.identity] != payload:
                    fail_definition("Option source bindings disagree")
                sources[source.identity] = payload
    return parse_catalogs(list(sources.values()))


def normalize_source(raw: object) -> dict[str, str]:
    if not is_string_object(raw):
        fail_definition("optionSource must be an object")
    if raw == {"kind": "local"}:
        return {"kind": "local"}
    if set(raw) != {"kind", "catalogId"} or raw.get("kind") != "catalog":
        fail_definition("optionSource requires local or catalog with catalogId")
    try:
        identity = UUID(str(raw["catalogId"]))
    except ValueError:
        fail_definition("catalogId must be a UUID")
    return {"kind": "catalog", "catalogId": str(identity)}


def resolve_source(
    config: Mapping[str, object],
    catalogs: tuple[Catalog, ...] = (),
    *,
    local_identity: str,
) -> OptionSourceSnapshot:
    source = normalize_source(config.get("optionSource", {"kind": "local"}))
    owner: dict[str, str] | None = None
    kind: Literal["local", "catalog"] = "local"
    identity = local_identity
    source_json: str | None = None
    raw = config.get("options", [])
    if source["kind"] == "catalog":
        catalog = next(
            (item for item in catalogs if str(item.id) == source["catalogId"]), None
        )
        if catalog is None:
            fail_definition("The referenced option catalog does not exist")
        kind, identity = "catalog", str(catalog.id)
        source_json = json.dumps(
            catalog_payload((catalog,))[0], sort_keys=True, separators=(",", ":")
        )
        owner = (
            {
                str(key): str(value)
                for key, value in catalog.owner.model_dump(by_alias=True).items()
            }
            if catalog.owner
            else None
        )
        raw = [
            item.model_dump(mode="json", exclude_none=True)
            | {"active": catalog.active and item.active}
            for item in catalog.items
        ]
    if not is_object_array(raw):
        fail_definition("Option source requires an options array")
    items: list[OptionItem] = []
    for index, entry in enumerate(raw):
        option = {"key": entry, "label": entry} if isinstance(entry, str) else entry
        if not is_string_object(option):
            fail_definition("Invalid option source item")
        items.append(
            OptionItem(
                UUID(str(option["id"])) if option.get("id") is not None else None,
                str(option["key"]),
                str(option["label"]),
                int(str(option.get("order", index))),
                option.get("active", True) is True,
                str(option.get("color", "#607d8b")),
                str(option["icon"]) if option.get("icon") is not None else None,
                str(option["description"])
                if option.get("description") is not None
                else None,
            )
        )
    ordered = tuple(sorted(items, key=lambda item: (item.order, item.key)))
    encoded = json.dumps(
        {
            "kind": kind,
            "identity": identity,
            "owner": owner,
            "source": source_json,
            "items": [item.payload() for item in ordered],
        },
        sort_keys=True,
        separators=(",", ":"),
    )
    return OptionSourceSnapshot(
        kind,
        identity,
        hashlib.sha256(encoded.encode()).hexdigest(),
        ordered,
        owner,
        source_json,
    )


def source_for_field(field: FieldDefinition) -> OptionSourceSnapshot:
    if field.option_source is not None:
        return field.option_source
    return resolve_source(field.config, local_identity=str(field.id))
