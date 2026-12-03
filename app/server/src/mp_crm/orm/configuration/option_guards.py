"""Publication preflight for existing values and managed catalog ownership."""

from collections.abc import Sequence
from uuid import UUID

from sqlalchemy import Text, select
from sqlalchemy.dialects.postgresql import ARRAY, array
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.options.models import Catalog
from mp_crm.options.publication import validate_catalog_changes, validate_field_defaults
from mp_crm.options.sources import source_for_field
from mp_crm.orm.pipelines import configuration as pipelines
from mp_crm.records.errors import fail_definition
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.storage import record_table


async def validate_catalog_publication(
    session: AsyncSession,
    before: tuple[Catalog, ...],
    after: tuple[Catalog, ...],
    *,
    managed_owner: dict[str, str] | None,
    validated_catalog_ids: frozenset[UUID] = frozenset(),
) -> None:
    validate_catalog_changes(
        before,
        after,
        managed_owner=managed_owner,
        validated_catalog_ids=validated_catalog_ids,
    )
    for catalog in after:
        if (
            catalog.owner is None
            or catalog.id in validated_catalog_ids
            or catalog.owner.model_dump(by_alias=True) == managed_owner
        ):
            continue
        raw = (
            await session.execute(
                select(pipelines.c.definition).where(
                    pipelines.c.object_key == catalog.owner.object_key
                )
            )
        ).scalar_one_or_none()
        if (
            not is_string_object(raw)
            or raw.get("statusField") != catalog.owner.status_field
        ):
            fail_definition("Managed catalog owner is absent")


async def validate_source_changes(
    session: AsyncSession,
    before: Sequence[ObjectDefinition],
    after: Sequence[ObjectDefinition],
) -> None:
    validate_field_defaults(before, after)
    proposed = {item.key: item for item in after}
    for definition in before:
        candidate = proposed.get(definition.key)
        if candidate is None:
            continue
        fields = {item.key: item for item in candidate.fields}
        for field in definition.fields:
            target = fields.get(field.key)
            if (
                target is None
                or field.type not in {"enum", "multi_enum"}
                or target.type != field.type
            ):
                continue
            old, new = source_for_field(field), source_for_field(target)
            if old.kind == new.kind == "local":
                by_key = {item.key: item for item in new.items}
                by_id = {item.id: item for item in new.items if item.id is not None}
                if any(
                    item.id is not None
                    and (
                        (item.key in by_key and by_key[item.key].id != item.id)
                        or (item.id in by_id and by_id[item.id].key != item.key)
                    )
                    for item in old.items
                ):
                    fail_definition("Published local option identities are immutable")
            if (old.kind, old.identity) == (new.kind, new.identity):
                continue
            keys = [item.key for item in new.items]
            table = record_table(definition)
            column = table.c[field.key]
            invalid = (
                ~column.in_(keys)
                if field.type == "enum"
                else ~column.op("<@")(array(keys, type_=Text()).cast(ARRAY(Text())))
            )
            if (
                await session.execute(
                    select(table.c.record_id)
                    .where(column.is_not(None), invalid)
                    .limit(1)
                )
            ).first():
                fail_definition(
                    "The new option source does not contain existing record values"
                )
