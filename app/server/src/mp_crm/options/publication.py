"""Stable catalog identities and exclusive ownership across publications."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.options.sources import source_for_field
from mp_crm.records.codec import decode
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from collections.abc import Sequence
    from uuid import UUID

    from mp_crm.options.models import Catalog
    from mp_crm.records.models import ObjectDefinition


def validate_catalog_changes(
    before: tuple[Catalog, ...],
    after: tuple[Catalog, ...],
    *,
    managed_owner: dict[str, str] | None = None,
    validated_catalog_ids: frozenset[UUID] = frozenset(),
) -> None:
    previous = {item.id: item for item in before}
    proposed = {item.id: item for item in after}
    if not previous.keys() <= proposed.keys():
        fail_definition("Published catalogs cannot be deleted; deactivate them instead")
    for identity, catalog in proposed.items():
        old = previous.get(identity)
        owner = catalog.owner.model_dump(by_alias=True) if catalog.owner else None
        if old is not None:
            if old.key != catalog.key or old.owner != catalog.owner:
                fail_definition("Published catalog keys and owners are immutable")
            items = {item.id: item for item in catalog.items}
            if not {item.id for item in old.items} <= items.keys():
                fail_definition(
                    "Published options cannot be deleted; deactivate them instead"
                )
            if any(items[item.id].key != item.key for item in old.items):
                fail_definition("Published option keys are immutable")
        if (
            owner is not None
            and old != catalog
            and owner != managed_owner
            and identity not in validated_catalog_ids
        ):
            fail_definition("Managed catalogs can only be changed by their owner")


def validate_field_defaults(
    before: Sequence[ObjectDefinition], after: Sequence[ObjectDefinition]
) -> None:
    previous = {
        (item.key, field.key): field for item in before for field in item.fields
    }
    for definition in after:
        for field in definition.fields:
            if (
                field.type not in {"enum", "multi_enum"}
                or not field.has_default
                or field.default is None
            ):
                continue
            old = previous.get((definition.key, field.key))
            if (
                old is not None
                and old.type == field.type
                and old.has_default
                and old.default == field.default
            ):
                continue
            value = decode(field, field.default)
            keys = (value,) if isinstance(value, str) else value
            active = {item.key for item in source_for_field(field).items if item.active}
            if not isinstance(keys, tuple) or not all(key in active for key in keys):
                fail_definition("A new default can only select active option keys")
