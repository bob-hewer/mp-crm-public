"Layout snapshots share entity schema publication, never an independent runtime editor."

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import delete, inspect, select
from sqlalchemy.dialects.postgresql import insert

from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.orm.execution.observer import action_change
from mp_crm.orm.presentation.tables import layouts
from mp_crm.presentation.display_paths import LayoutDisplayPaths
from mp_crm.presentation.layouts import LayoutDocument, parse_layout
from mp_crm.presentation.mini_tables import validate_mini_table_references
from mp_crm.records.errors import fail_definition

if TYPE_CHECKING:
    from collections.abc import Sequence

    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.models import ObjectDefinition


def digest(documents: Sequence[LayoutDocument]) -> str:
    payload = [
        (item.entity, item.kind, json.loads(item.source))
        for item in sorted(documents, key=lambda item: (item.entity, item.kind))
    ]
    return hashlib.sha256(
        json.dumps(
            payload, sort_keys=True, ensure_ascii=False, separators=(",", ":")
        ).encode()
    ).hexdigest()


@dataclass(frozen=True, slots=True)
class LayoutPlan:
    before: tuple[LayoutDocument, ...]
    requested: tuple[LayoutDocument, ...]
    changes: tuple[LayoutDocument, ...]
    removals: tuple[LayoutDocument, ...]

    def payload(self) -> dict[str, object]:
        return {
            "layoutBaseRevision": digest(self.before),
            "layoutSourceDigest": digest(self.requested),
            "layoutChanges": [
                {"entity": item.entity, "kind": item.kind} for item in self.changes
            ],
            "layoutRemovals": [
                {"entity": item.entity, "kind": item.kind} for item in self.removals
            ],
        }


async def stored_layouts(
    connection: AsyncConnection,
    definitions: Sequence[ObjectDefinition],
) -> dict[tuple[str, str], LayoutDocument]:
    by_id = {item.id: item for item in definitions}
    existing_names = set(
        await connection.run_sync(lambda sync: inspect(sync).get_table_names())
    )
    if layouts.name not in existing_names:
        return {}
    stored: dict[tuple[str, str], LayoutDocument] = {}
    rows = (await connection.execute(select(layouts))).mappings()
    for row in rows:
        definition = by_id.get(row["object_id"])
        if definition is None:
            fail_definition("Stored layout has no owning entity")
        source = str(row["source_json"])
        stored[(definition.key, str(row["kind"]))] = LayoutDocument(
            definition.key, str(row["kind"]), source
        )
    return stored


async def prepare_layouts(
    connection: AsyncConnection,
    definitions: Sequence[ObjectDefinition],
    sources: Sequence[object] | None = None,
    *,
    existing_definitions: Sequence[ObjectDefinition] | None = None,
) -> LayoutPlan:
    by_key = {item.key: item for item in definitions}
    before = await stored_layouts(
        connection,
        definitions if existing_definitions is None else existing_definitions,
    )
    # Schema/bootstrap operations that do not carry layout resources must not
    # silently turn absence into deletion. Configuration publication passes an
    # explicit sequence, including [] when the user really requests resets.
    if sources is None:
        stored = tuple(before.values())
        return LayoutPlan(stored, stored, (), ())

    paths = LayoutDisplayPaths(definitions)
    requested: dict[tuple[str, str], LayoutDocument] = {}
    for raw in sources:
        if not is_string_object(raw):
            fail_definition("Layout requires an entity")
        entity = raw.get("entity")
        if not isinstance(entity, str):
            fail_definition("Layout requires an entity")
        definition = by_key.get(entity)
        if definition is None:
            fail_definition("Layout references an unknown entity")
        parsed = parse_layout(raw, definition, paths=paths)
        key = (parsed.entity, parsed.kind)
        if key in requested:
            fail_definition("Duplicate layout resource")
        requested[key] = parsed
    for item in requested.values():
        parse_layout(item.payload(), by_key[item.entity])
    validate_mini_table_references(tuple(requested.values()), definitions)
    changes = tuple(item for key, item in requested.items() if before.get(key) != item)
    removals = tuple(item for key, item in before.items() if key not in requested)
    return LayoutPlan(
        tuple(before.values()),
        tuple(requested.values()),
        changes,
        removals,
    )


async def apply_layouts(
    connection: AsyncConnection,
    definitions: Sequence[ObjectDefinition],
    plan: LayoutPlan,
) -> None:
    by_key = {item.key: item for item in definitions}
    for item in plan.removals:
        definition = by_key.get(item.entity)
        if definition is None:
            continue  # Owning object and its layouts were removed together.
        await connection.execute(
            delete(layouts).where(
                layouts.c.object_id == definition.id,
                layouts.c.kind == item.kind,
            )
        )
        action_change(
            connection, "layout.reset", item.entity, None, {"kind": item.kind}
        )
    for item in plan.changes:
        statement = insert(layouts).values(
            object_id=by_key[item.entity].id, kind=item.kind, source_json=item.source
        )
        await connection.execute(
            statement.on_conflict_do_update(
                index_elements=[layouts.c.object_id, layouts.c.kind],
                set_={"source_json": statement.excluded.source_json},
            )
        )
        action_change(
            connection, "layout.publish", item.entity, None, {"kind": item.kind}
        )
