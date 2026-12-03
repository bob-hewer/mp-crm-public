"""The pipeline owner projects its stages to one managed catalog publication."""

from __future__ import annotations

from typing import TYPE_CHECKING

from mp_crm.options.models import (
    Catalog,
    CatalogItem,
    CatalogOwner,
    managed_catalog_identity,
    managed_item_identity,
)
from mp_crm.options.sources import source_for_field
from mp_crm.pipelines.metadata import inline_options

if TYPE_CHECKING:
    from mp_crm.pipelines.models import PipelineConfiguration
    from mp_crm.records.models import ObjectDefinition


def managed_catalog(
    definition: ObjectDefinition,
    config: PipelineConfiguration,
    catalogs: tuple[Catalog, ...],
) -> Catalog:
    identity = managed_catalog_identity(definition.key, config.status_field)
    previous = next((catalog for catalog in catalogs if catalog.id == identity), None)
    known = {item.key: item for item in previous.items} if previous else {}
    # Preserve every pre-existing backing key when binding an existing status field.
    field = next(
        (field for field in definition.fields if field.key == config.status_field), None
    )
    if field is not None:
        for index, item in enumerate(source_for_field(field).items):
            known.setdefault(
                item.key,
                CatalogItem(
                    id=managed_item_identity(identity, item.key),
                    key=item.key,
                    label=item.label,
                    order=index,
                    active=False,
                    color=item.color,
                    icon=item.icon,
                    description=item.description,
                ),
            )
    stages = inline_options(config)
    active = {stage["key"] for stage in stages}
    result = {
        key: item.model_copy(update={"active": False}) for key, item in known.items()
    }
    for order, stage in enumerate(stages):
        key = stage["key"]
        previous_item = known.get(key)
        result[key] = CatalogItem(
            id=managed_item_identity(identity, key),
            key=key,
            label=stage["label"],
            color=stage["color"],
            order=order,
            active=key in active,
            icon=previous_item.icon if previous_item else None,
            description=previous_item.description if previous_item else None,
        )
    return Catalog(
        id=identity,
        key=previous.key if previous else "pipeline_" + identity.hex,
        label=previous.label
        if previous
        else f"{definition.key} · {config.status_field}",
        owner=CatalogOwner(
            kind="pipeline", objectKey=definition.key, statusField=config.status_field
        ),
        items=tuple(result.values()),
    )
