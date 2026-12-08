"""Ordered record-component fences below the shared maintenance/schema gate."""

from __future__ import annotations

import hashlib
import logging
from dataclasses import replace
from typing import TYPE_CHECKING

from psycopg import Error as PostgresError
from sqlalchemy import BigInteger, column, func, select, text, true, values
from sqlalchemy.exc import DBAPIError

from mp_crm.orm.calculations.invalidation import affected_outputs
from mp_crm.orm.calculations.lock_plan import record_component
from mp_crm.orm.calculations.locking import CALCULATION_LOCK, set_operation_mode
from mp_crm.orm.calculations.read_snapshot import collection_snapshot
from mp_crm.orm.identity.tables import ADMINISTRATION_LOCK
from mp_crm.orm.transaction_info import set_transaction_info
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.records.operation_scope import (
    IDENTITY_OBJECTS,
    RecordTarget,
    operation_target,
    record_roots,
)
from mp_crm.records.task_deadline import TASK_DEADLINE_FIELDS

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncSession
    from sqlalchemy.sql import Executable

    from mp_crm.calculations.catalogue import CalculationCatalogue
    from mp_crm.orm.cache_proof import RuntimeCacheProof
    from mp_crm.records.registry import Registry
    from mp_crm.relations.models import RecordReference

SCOPE_KEY = "mp_crm_record_operation_objects"
TARGETS_KEY = "mp_crm_record_operation_targets"
_FIELDS_KEY = "mp_crm_record_operation_scalar_fields"
_LOGGER = logging.getLogger(__name__)


async def lock_statement(
    session: AsyncSession, statement: Executable, *, kind: str
) -> None:
    try:
        await session.execute(statement)
    except DBAPIError as error:
        if isinstance(error.orig, PostgresError) and error.orig.sqlstate in {
            "40P01",
            "55P03",
            "57014",
        }:
            _LOGGER.warning(
                "Calculation %s lock failed (SQLSTATE %s); transaction must roll back",
                kind,
                error.orig.sqlstate,
                extra={"lock_kind": kind, "sqlstate": error.orig.sqlstate},
            )
        raise


def scoped_records(session: AsyncSession) -> bool:
    return isinstance(session.info.get(SCOPE_KEY), frozenset)


def require_scope(
    session: AsyncSession, object_key: str, *, write: bool = False
) -> None:
    scope = session.info.get(SCOPE_KEY)
    if (
        isinstance(scope, frozenset)
        and object_key not in scope
        and (write or object_key not in IDENTITY_OBJECTS)
    ):
        message = "Record operation exceeded its declared dependency component"
        raise RuntimeError(message)


def require_record_target(session: AsyncSession, reference: RecordReference) -> None:
    targets = session.info.get(TARGETS_KEY)
    if isinstance(targets, frozenset) and reference not in targets:
        message = "Record mutation exceeded its declared calculation targets"
        raise RuntimeError(message)


def require_scalar_fields(session: AsyncSession, fields: frozenset[str]) -> None:
    scope = session.info.get(_FIELDS_KEY)
    if isinstance(scope, frozenset) and not fields <= scope:
        message = "Record mutation exceeded its declared scalar fields"
        raise RuntimeError(message)


def require_structural_scope(session: AsyncSession) -> None:
    targets = session.info.get(TARGETS_KEY)
    if targets is not None:
        message = "Structural mutation exceeded its declared calculation plan"
        raise RuntimeError(message)


def _identity(namespace: str, key: str) -> int:
    return int.from_bytes(
        hashlib.sha256((namespace + ":" + key).encode()).digest()[:8], signed=True
    )


def _precise_target(
    catalogue: CalculationCatalogue,
    roots: frozenset[str] | None,
    *,
    read: bool,
) -> RecordTarget | None:
    target = operation_target()
    if target is None or roots != frozenset({target.reference.object_key}):
        return None
    definition = catalogue.objects.get(target.reference.object_key)
    if definition is None:
        return None
    if read:
        return target if target.fields is None else None
    # A linked validation rule follows the current relation membership and may
    # lock a second owner's row (e.g. two payments checking the same order line).
    # A scalar-only target plan cannot describe that write's complete read set.
    related_validation = any(
        not field.archived
        and isinstance(rule := field.rules.get("validation"), dict)
        and "relatedObject" in rule
        for field in definition.fields
    )
    # Stage transitions may add scalar/relation effects not present in the
    # incoming patch. Such commands retain their complete structural plan.
    if (
        target.fields is None
        or related_validation
        or any(
            field.config.get("pipelineRole") is not None for field in definition.fields
        )
        or (
            definition.key == "Task"
            and target.fields
            & (TASK_DEADLINE_FIELDS | {"completed", "stageId", "boardId"})
        )
        or (definition.key == "TaskList" and "isPrivate" in target.fields)
    ):
        return None
    fields = {field.key: field for field in definition.fields}
    if any(
        key not in fields or fields[key].type in {"relation", "relation_many"}
        for key in target.fields
    ):
        return None
    calendar = entity_ui(definition).calendar
    selected = target.fields
    if calendar and target.fields & calendar.temporal_fields:
        selected = selected | calendar.temporal_fields
    return replace(target, fields=selected | {"updatedAt", "updatedBy"})


async def _table_fences(
    session: AsyncSession,
    registry: Registry,
    catalogue: CalculationCatalogue,
    objects: set[str],
    *,
    read: bool,
) -> None:
    mode = "SHARE" if read else "ROW EXCLUSIVE"
    preparer = session.get_bind().dialect.identifier_preparer
    names: list[str] = []
    for key in sorted(objects):
        definition = catalogue.objects.get(key)
        if definition is None:
            # Registry/application retains the canonical not-found response;
            # planning an invalid route must not turn that into a KeyError.
            continue
        table = await registry.table(session, definition)
        names.append(preparer.format_table(table))
    if names:
        # PostgreSQL acquires the listed locks in order. Use registry-owned
        # quoted names and retain the same mode for every table in the fence.
        await lock_statement(
            session, text(f"LOCK TABLE {', '.join(names)} IN {mode} MODE"), kind="table"
        )


async def _record_fences(
    session: AsyncSession, records: frozenset[RecordReference], *, read: bool
) -> None:
    row_lock = func.pg_advisory_xact_lock_shared if read else func.pg_advisory_xact_lock
    identities = sorted(
        {
            _identity(
                "calculation-record",
                reference.object_key + ":" + str(reference.record_id),
            )
            for reference in records
        }
    )
    rows = values(column("lock_id", BigInteger), name="lock_targets").data(
        [(identity,) for identity in identities]
    )
    # Sort below the volatile lock call: PostgreSQL may evaluate target-list
    # functions before a top-level sort. One round trip covers the bounded set.
    ordered = (
        select(rows.c.lock_id)
        .order_by(rows.c.lock_id)
        .subquery("ordered_calculation_locks")
    )
    await lock_statement(session, select(row_lock(ordered.c.lock_id)), kind="record")


async def lock_record_operation(
    session: AsyncSession,
    registry: Registry,
    *,
    read: bool,
    cache_proof: RuntimeCacheProof | None = None,
) -> bool:
    roots = record_roots()
    if (not roots and not (read and roots is None)) or (
        roots is not None and roots & IDENTITY_OBJECTS
    ):
        return False
    await session.execute(select(func.set_config("lock_timeout", "5s", true())))
    # Unscoped commands/publication keep the exclusive maintenance gate. This
    # shared gate never serializes two explicitly scoped record operations.
    await lock_statement(
        session,
        select(func.pg_advisory_xact_lock_shared(CALCULATION_LOCK)),
        kind="maintenance",
    )
    if cache_proof is None:
        await session.execute(
            select(func.pg_advisory_xact_lock_shared(ADMINISTRATION_LOCK))
        )
    else:
        await cache_proof.lock_administration(session, shared=True)
    catalogue = await registry.catalogue(session)
    # An outer read without declared roots may read any component. Fence all
    # components up front, in the same order, while still allowing other reads.
    objects = set(catalogue.objects) if roots is None else _component(catalogue, roots)
    if read and collection_snapshot(session):
        set_transaction_info(
            session, SCOPE_KEY, _through_shared_tags(catalogue, objects)
        )
        set_operation_mode(session, read=True)
        return True
    precise = _precise_target(catalogue, roots, read=read)
    if (
        not read
        and precise is not None
        and precise.fields is not None
        and not affected_outputs(
            catalogue,
            frozenset({precise.reference}),
            {precise.reference: precise.fields},
        )
        and not any(
            field.virtual
            for field in catalogue.objects[precise.reference.object_key].fields
        )
    ):
        # This patch cannot alter a computed result or require a virtual response
        # read. Canonical identity FOR UPDATE is sufficient; materialization takes
        # the same identity lock before capturing a derived target's before.
        await _table_fences(
            session,
            registry,
            catalogue,
            {precise.reference.object_key},
            read=False,
        )
        set_transaction_info(session, TARGETS_KEY, frozenset({precise.reference}))
        set_transaction_info(session, _FIELDS_KEY, precise.fields)
        set_transaction_info(
            session, SCOPE_KEY, _through_shared_tags(catalogue, objects)
        )
        set_operation_mode(session, read=False)
        return True
    await _data_fences(session, registry, catalogue, objects, read=read)
    if not read and roots and roots & {"Task", "TaskList"}:
        await lock_statement(
            session,
            select(func.pg_advisory_xact_lock(_identity("task", "deadline"))),
            kind="task deadline",
        )
    return True


async def _data_fences(
    session: AsyncSession,
    registry: Registry,
    catalogue: CalculationCatalogue,
    objects: set[str],
    *,
    read: bool,
) -> None:
    roots = record_roots()
    targets = {
        key
        for root in (catalogue.objects if roots is None else roots)
        for key in catalogue.calculation_components.get(root, ())
    }
    precise = _precise_target(catalogue, roots, read=read)
    membership_lock = (
        func.pg_advisory_xact_lock_shared
        if read or precise is not None
        else func.pg_advisory_xact_lock
    )
    for key in sorted(targets):
        await lock_statement(
            session,
            select(membership_lock(_identity("calculation-membership", key))),
            kind="membership",
        )
    records = None
    if precise is not None:
        records = (
            await record_component(session, catalogue, registry, precise.reference)
            if targets
            else frozenset({precise.reference})
        )
    data_lock = (
        func.pg_advisory_xact_lock_shared
        if read or records is not None
        else func.pg_advisory_xact_lock
    )
    for key in sorted(targets):
        await lock_statement(
            session,
            select(data_lock(_identity("record-component", key))),
            kind="component",
        )
    if not read or records is None:
        table_targets = (
            objects
            if records is None
            else targets | {reference.object_key for reference in records}
        )
        await _table_fences(session, registry, catalogue, table_targets, read=read)
    if records is not None:
        if targets:
            await _record_fences(session, records, read=read)
        set_transaction_info(session, TARGETS_KEY, records)
    set_transaction_info(session, SCOPE_KEY, _through_shared_tags(catalogue, objects))
    set_operation_mode(session, read=read)


def _component(catalogue: CalculationCatalogue, roots: frozenset[str]) -> set[str]:
    objects = set(roots)
    for root in roots:
        objects.update(catalogue.record_components.get(root, ()))
    return objects


def _through_shared_tags(
    catalogue: CalculationCatalogue, objects: set[str]
) -> frozenset[str]:
    """Allow row-scoped tag access without joining unrelated components."""
    extra = {
        "Tag"
        for key in objects
        if (definition := catalogue.objects.get(key)) is not None
        and any(relation.shared_tags for relation in definition.relations)
    }
    return frozenset(objects | extra)
