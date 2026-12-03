"""Retain omitted native fields inside the caller's publication transaction."""

from __future__ import annotations

import json
from collections import defaultdict
from dataclasses import dataclass
from typing import TYPE_CHECKING, Literal, cast
from uuid import UUID, uuid4

from sqlalchemy import (
    Boolean,
    Column,
    MetaData,
    String,
    Table,
    Uuid,
    delete,
    func,
    select,
    text,
    tuple_,
    update,
)

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    ConfigurationInvalidError,
)
from mp_crm.core.configuration.lifecycle import remove_field_resources
from mp_crm.fields.catalogue import ARRAY_TYPES, RELATION_TYPES, TEXT_TYPES
from mp_crm.orm.collaboration.tables import attachments
from mp_crm.orm.system_publication import needs_system_capability
from mp_crm.records.storage import (
    fields_table,
    identity_table,
    objects_table,
    record_table,
)

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession
    from sqlalchemy.sql.elements import ColumnElement

    from mp_crm.records.models import FieldDefinition, ObjectDefinition


RETIREMENT_METADATA = MetaData()
retirements = Table(
    "mp_field_retirement",
    RETIREMENT_METADATA,
    Column("object_key", String(63), primary_key=True),
    Column("field_key", String(63), primary_key=True),
    Column("decision_id", Uuid[UUID], nullable=False),
    Column("title", String, nullable=False),
    Column("pending", Boolean, nullable=False),
)


async def install_field_retirements(connection: AsyncConnection) -> None:
    await connection.run_sync(RETIREMENT_METADATA.create_all)


def _entities(payload: dict[str, object]) -> dict[str, dict[str, object]]:
    return {
        str(item["key"]): item
        for item in cast("list[dict[str, object]]", payload["entities"])
    }


def _fields(entity: dict[str, object]) -> dict[str, dict[str, object]]:
    return cast("dict[str, dict[str, object]]", entity["fields"])


def _title(payload: dict[str, object], owner: str, key: str) -> str:
    translations = cast("dict[str, dict[str, object]]", payload["translations"])
    for locale in dict.fromkeys(("ru", "en", *translations)):
        entities = cast(
            "dict[str, dict[str, object]]",
            translations.get(locale, {}).get("entities", {}),
        )
        labels = cast("dict[str, str]", entities.get(owner, {}).get("fields", {}))
        if key in labels:
            return labels[key]
    return key


def _present(table: Table, field: FieldDefinition) -> ColumnElement[bool]:
    column = table.c[field.key]
    if field.value_type in ARRAY_TYPES:
        return func.cardinality(column) > 0
    if field.value_type in TEXT_TYPES | {"enum"}:
        return column != ""
    if field.value_type in {"rich_text", "image"}:
        return func.jsonb_typeof(column) != "null"
    return column.is_not(None)


async def _has_values(
    session: AsyncSession, table: Table, field: FieldDefinition
) -> bool:
    return bool(
        await session.scalar(
            select(select(1).select_from(table).where(_present(table, field)).exists())
        )
    )


async def strip_retirements(
    session: AsyncSession, operational: ConfigurationBundle
) -> ConfigurationBundle:
    rows = (
        await session.execute(select(retirements.c.object_key, retirements.c.field_key))
    ).all()
    if not rows:
        return operational
    payload = operational.payload()
    entities = _entities(payload)
    removed: dict[str, set[str]] = defaultdict(set)
    for owner, key in rows:
        if owner in entities and key in _fields(entities[owner]):
            del _fields(entities[owner])[key]
            removed[owner].add(key)
    remove_field_resources(payload, removed)
    return ConfigurationBundle.parse(payload, installed=True)


async def _forget_reappeared(
    session: AsyncSession,
    known: set[tuple[str, str]],
    proposed: dict[str, dict[str, object]],
    *,
    discover: bool,
) -> None:
    restored = [
        (owner, key)
        for owner, key in known
        if (owner not in proposed and not discover)
        or (owner in proposed and key in _fields(proposed[owner]))
    ]
    if restored:
        await session.execute(
            delete(retirements).where(
                tuple_(retirements.c.object_key, retirements.c.field_key).in_(restored)
            )
        )


async def prepare_retirements(  # noqa: PLR0913 - explicit projection and publication modes
    session: AsyncSession,
    current: ConfigurationBundle,
    source: ConfigurationBundle,
    *,
    protected: frozenset[tuple[str, str]] = frozenset(),
    discover: bool = True,
    persist: bool = True,
) -> ConfigurationBundle:
    """Preview uses persist=False. Ordinary edits carry only known retained fields."""
    known = {
        (row.object_key, row.field_key)
        for row in await session.execute(select(retirements))
    }
    if not discover and not known:
        return source
    before, after = current.payload(), source.payload()
    proposed = _entities(after)
    previous = _entities(before)
    if persist and known:
        await _forget_reappeared(session, known, proposed, discover=discover)
    changed = False
    for owner in current.definitions:
        if owner.key not in proposed:
            continue
        fields = _fields(proposed[owner.key])
        table = record_table(owner)
        for field in owner.fields:
            pair = (owner.key, field.key)
            if field.key in fields:
                continue
            if not discover and pair not in known:
                continue
            if (
                pair in protected
                or field.type in RELATION_TYPES | {"image"}
                or field.key
                in {owner.title_field, owner.owner_field, owner.group_field}
            ):
                message = (
                    f"Missing protected or structural field {owner.key}.{field.key}"
                )
                raise ConfigurationInvalidError(message)
            if pair not in known and persist:
                await session.execute(
                    retirements.insert().values(
                        object_key=owner.key,
                        field_key=field.key,
                        decision_id=uuid4(),
                        title=_title(before, *pair),
                        pending=await _has_values(session, table, field),
                    )
                )
            fields[field.key] = _fields(previous[owner.key])[field.key] | {
                "archived": True,
                "deleted": True,
            }
            changed = True
    return ConfigurationBundle.parse(after, installed=True) if changed else source


def _targets(
    owner: ObjectDefinition, source: FieldDefinition, protected: frozenset[str]
) -> list[FieldDefinition]:
    return [
        field
        for field in owner.fields
        if not field.archived
        and field.key not in protected
        and field.type == source.type
        and field.value_type == source.value_type
        and not field.computed
        and field.key != source.key
    ]


async def list_pending(
    session: AsyncSession,
    operational: ConfigurationBundle,
    protected: dict[str, frozenset[str]] | None = None,
) -> list[dict[str, object]]:
    payload = operational.payload()
    owners = {item.key: item for item in operational.definitions}
    pending: list[dict[str, object]] = []
    for row in await session.execute(
        select(retirements)
        .where(retirements.c.pending)
        .order_by(retirements.c.object_key, retirements.c.field_key)
    ):
        owner = owners[row.object_key]
        source = owner.field(row.field_key)
        if source.key in (protected or {}).get(owner.key, frozenset()):
            continue
        table = record_table(owner)
        if not await _has_values(session, table, source):
            continue
        pending.append(
            {
                "decisionId": str(row.decision_id),
                "objectKey": owner.key,
                "fieldKey": source.key,
                "title": row.title,
                "type": source.type,
                "targets": [
                    {"key": field.key, "title": _title(payload, owner.key, field.key)}
                    for field in _targets(
                        owner, source, (protected or {}).get(owner.key, frozenset())
                    )
                    if not await _has_values(session, table, field)
                ],
            }
        )
    return pending


@dataclass(frozen=True, slots=True)
class RetirementDecision:
    decision_id: UUID
    object_key: str
    field_key: str
    action: Literal["keep", "delete", "transfer"]
    target_key: str | None = None
    confirmation: str = ""


async def resolve_retirement(
    session: AsyncSession,
    operational: ConfigurationBundle,
    decision: RetirementDecision,
    protected: frozenset[str] = frozenset(),
) -> ConfigurationBundle:
    match = (
        retirements.c.object_key == decision.object_key,
        retirements.c.field_key == decision.field_key,
        retirements.c.decision_id == decision.decision_id,
    )
    pending = await session.scalar(
        select(retirements.c.pending).where(*match).with_for_update()
    )
    if not pending:
        raise ConfigurationConflictError
    if decision.action == "keep":
        await session.execute(update(retirements).where(*match).values(pending=False))
        return operational
    payload = operational.payload()
    owner = next(
        item for item in operational.definitions if item.key == decision.object_key
    )
    field = owner.field(decision.field_key)
    if decision.action == "delete" and decision.confirmation != field.key:
        message = "Type the exact metadata key to confirm permanent deletion"
        raise ConfigurationInvalidError(message)
    if decision.action == "transfer":
        target = next(
            (
                item
                for item in _targets(owner, field, protected)
                if item.key == decision.target_key
            ),
            None,
        )
        if target is None:
            raise ConfigurationConflictError
        await _transfer(session, owner, field, target, decision.decision_id)
    if field.type == "attachments":
        await _resolve_attachments(session, decision)
    del _fields(_entities(payload)[owner.key])[field.key]
    remove_field_resources(payload, {owner.key: {field.key}})
    await session.execute(delete(retirements).where(*match))
    return ConfigurationBundle.parse(payload, installed=True)


async def _resolve_attachments(
    session: AsyncSession, decision: RetirementDecision
) -> None:
    target = decision.target_key if decision.action == "transfer" else None
    guarded = await session.scalar(
        text(
            "SELECT to_regprocedure("
            "'mp_resolve_retained_attachments(text,text,text,uuid)')"
        )
    )
    if guarded is not None:
        await session.execute(
            text(
                "SELECT mp_resolve_retained_attachments("
                ":owner,:source,:target,:decision)"
            ),
            {
                "owner": decision.object_key,
                "source": decision.field_key,
                "target": target,
                "decision": decision.decision_id,
            },
        )
        return
    matches = (
        attachments.c.object_id
        == select(objects_table.c.id)
        .where(objects_table.c.key == decision.object_key)
        .scalar_subquery(),
        attachments.c.field_key == decision.field_key,
    )
    if target is None:
        await session.execute(delete(attachments).where(*matches))
    else:
        await session.execute(
            update(attachments).where(*matches).values(field_key=target)
        )


async def _transfer(
    session: AsyncSession,
    owner: ObjectDefinition,
    field: FieldDefinition,
    target: FieldDefinition,
    decision_id: UUID,
) -> None:
    table = record_table(owner)
    connection = await session.connection()
    if await connection.run_sync(needs_system_capability, owner):
        source_id = await session.scalar(
            select(fields_table.c.id)
            .join(objects_table)
            .where(objects_table.c.key == owner.key, fields_table.c.key == field.key)
        )
        if await _has_values(session, table, target):
            raise ConfigurationConflictError
        await session.execute(
            text("SELECT mp_publish_system_field(:entity, CAST(:command AS jsonb))"),
            {
                "entity": owner.key,
                "command": json.dumps(
                    {
                        "operation": "transfer_retained",
                        "key": field.key,
                        "fieldId": str(source_id),
                        "type": field.type,
                        "target": target.key,
                        "decisionId": str(decision_id),
                    }
                ),
            },
        )
    else:
        dialect = connection.dialect.identifier_preparer
        await connection.exec_driver_sql(
            "LOCK TABLE " + dialect.format_table(table) + " IN SHARE ROW EXCLUSIVE MODE"
        )
        if await _has_values(session, table, target):
            raise ConfigurationConflictError
        moved = (
            update(table)
            .where(_present(table, field))
            .values({target.key: table.c[field.key]})
            .returning(table.c.record_id)
            .cte("transferred")
        )
        await session.execute(
            update(identity_table)
            .where(identity_table.c.id.in_(select(moved.c.record_id)))
            .values(version=identity_table.c.version + 1, updated_at=func.now())
        )
    await connection.exec_driver_sql("SET CONSTRAINTS ALL IMMEDIATE")


async def overlay_retirements(
    session: AsyncSession,
    operational: ConfigurationBundle,
    logical_candidate: ConfigurationBundle,
    *,
    persist: bool = False,
) -> ConfigurationBundle:
    return await prepare_retirements(
        session, operational, logical_candidate, discover=False, persist=persist
    )
