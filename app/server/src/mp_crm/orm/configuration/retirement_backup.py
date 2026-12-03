"""Restore retained native columns before writing the backup's record rows."""

from collections.abc import Mapping
from typing import cast
from uuid import UUID

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.configuration.field_retirements import retirements


async def restore_retained_columns(
    session: AsyncSession,
    repository: IConfigurationRepository,
    actor: UUID,
    settings: Mapping[str, dict[str, object]],
) -> None:
    stored = [
        row
        for token, row in settings.items()
        if token.startswith(retirements.name + "/")
    ]
    if not stored:
        return
    original = await repository.export_operational()
    active, retired = original.payload(), original.payload()
    active_entities = {
        str(item["key"]): item
        for item in cast("list[dict[str, object]]", active["entities"])
    }
    retired_entities = {
        str(item["key"]): item
        for item in cast("list[dict[str, object]]", retired["entities"])
    }
    known = {
        (row.object_key, row.field_key)
        for row in await session.execute(select(retirements))
    }
    for row in stored:
        owner, key, spec = (
            row.get("object_key"),
            row.get("field_key"),
            row.get("definition"),
        )
        if (
            not isinstance(owner, str)
            or owner not in active_entities
            or not isinstance(key, str)
            or not is_string_object(spec)
            or spec.get("archived") is not True
            or spec.get("deleted") is not True
        ):
            msg = "Retained field backup needs its object and archived field definition"
            raise InvalidBackupError(msg)
        fields = cast("dict[str, object]", active_entities[owner]["fields"])
        if key in fields:
            if (owner, key) not in known or spec != fields[key]:
                msg = f"Retained field conflicts with installed field {owner}.{key}"
                raise InvalidBackupError(msg)
            continue
        # The schema publisher requires new columns to start active. Both
        # transitions are uncommitted and use the same validated publisher.
        fields[key] = {
            k: v
            for k, v in spec.items()
            if k not in {"archived", "deleted", "defaultValue"}
        } | {"required": False}
        if spec.get("type") == "boolean":
            # A temporary two-state column would fill unrelated records with false.
            fields[key] = {"type": "boolean", "config": {"nullable": True}}
        cast("dict[str, object]", retired_entities[owner]["fields"])[key] = spec
    introduced = ConfigurationBundle.parse(active, installed=True)
    if introduced.digest != original.digest:
        await repository.activate_operational(
            introduced, original.digest, actor, frozenset()
        )
        await repository.activate_operational(
            ConfigurationBundle.parse(retired, installed=True),
            introduced.digest,
            actor,
            frozenset(),
        )
