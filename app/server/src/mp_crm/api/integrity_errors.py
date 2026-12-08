"""Classify database conflicts without exposing constraint names or values."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING

from psycopg.errors import UniqueViolation

from mp_crm.api.validation_messages import validation_message
from mp_crm.orm.relations.tables import relation_table_name
from mp_crm.records.errors import RelationCardinalityConflictError
from mp_crm.records.index_definitions import (
    physical_index_name,
    relation_unique_table_name,
    storage_indexes,
)
from mp_crm.records.naming import physical_table_name

if TYPE_CHECKING:
    from collections.abc import Callable, Iterable, Iterator

    from fastapi import Request
    from sqlalchemy.exc import IntegrityError

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.records.models import ObjectDefinition
    from mp_crm.relations.graph import RelationGraph
    from mp_crm.relations.models import RelationDefinition


@dataclass(frozen=True)
class _RecordWrite:
    definition: ObjectDefinition
    graph: RelationGraph | None
    fields: frozenset[str]


def record_write_diagnostics(
    request: Request, fields: Iterable[str]
) -> Callable[[RecordDecision], None]:
    # The outer authentication transaction may discover a deferred violation at
    # commit, after the actor and external field projection have left scope.
    submitted = tuple(fields)

    def authorized(decision: RecordDecision) -> None:
        request.state.record_write = _RecordWrite(
            decision.definition,
            decision.graph,
            frozenset(key for key in submitted if decision.field_readable(key)),
        )

    return authorized


def _unique_fields(
    form: _RecordWrite, table: str, constraint: str
) -> tuple[str, tuple[str, ...]] | None:
    obj = form.definition
    key = None
    members: list[str] = []
    for index in storage_indexes(obj):
        if not index.unique:
            continue
        if (
            table == physical_table_name(obj)
            and constraint == physical_index_name(obj.key, index.key)
        ) or table == relation_unique_table_name(obj.id, index.key):
            key = (
                "apiValidationUniqueValue"
                if len(index.fields) == 1
                else "apiValidationUniqueSet"
            )
            members.extend(member for member in index.fields if member in form.fields)
            break

    # An inverse relation can change a unique tuple on the opposite object.
    # Only the submitted endpoint belongs to the form being corrected.
    for field, edge in _submitted_edges(form):
        if table == relation_table_name(edge) and constraint in {
            f"uq_{edge.id.hex}_source",
            f"uq_{edge.id.hex}_target",
        }:
            return "apiValidationUniqueRelation", (field,)
        forward = edge.source.key == obj.key and edge.spec.source_field == field
        opposite = (
            [(target, edge.spec.inverse_field(target.key)) for target in edge.targets]
            if forward
            else [(edge.source, edge.spec.source_field)]
        )
        if any(
            index.unique
            and member in index.fields
            and table == relation_unique_table_name(target.id, index.key)
            for target, member in opposite
            for index in target.indexes
        ):
            key = "apiValidationUniqueSet"
            if field not in members:
                members.append(field)
    return (key, tuple(members)) if key is not None else None


def _submitted_edges(form: _RecordWrite) -> Iterator[tuple[str, RelationDefinition]]:
    if form.graph is not None:
        for field in form.definition.fields:
            if field.key in form.fields and field.type in {"relation", "relation_many"}:
                yield field.key, form.graph.endpoint(form.definition.key, field.key)


def integrity_details(
    request: Request, error: IntegrityError | RelationCardinalityConflictError
) -> dict[str, object] | None:
    form = getattr(request.state, "record_write", None)
    if not isinstance(form, _RecordWrite):
        return None
    if isinstance(error, RelationCardinalityConflictError):
        violation = (
            error.label_key,
            tuple(
                field
                for field, edge in _submitted_edges(form)
                if edge.id == error.relation_id
            ),
        )
    elif isinstance(error.orig, UniqueViolation):
        violation = _unique_fields(
            form,
            error.orig.diag.table_name or "",
            error.orig.diag.constraint_name or "",
        )
    else:
        return None
    if violation is None:
        return None
    key, fields = violation
    return {
        "validationMessages": [validation_message(key, field) for field in fields]
        or [validation_message(key, None)]
    }


def integrity_message(error: IntegrityError) -> str:
    original = error.orig
    if isinstance(original, UniqueViolation):
        constraint = original.diag.constraint_name or ""
        table = original.diag.table_name or ""
        if table == "mp_command_replay" and constraint == "mp_command_replay_pkey":
            return "Idempotency key conflicts with an existing request"
        if table.startswith("rel_") and re.fullmatch(
            r"uq_[a-f0-9]{32}_(?:source|target)", constraint
        ):
            return "A unique relation endpoint is already occupied"
        if re.fullmatch(r"rel_unique_[0-9a-f]{32}", table):
            return "A record with these unique values already exists"
        if table.startswith("record_") and (
            constraint.startswith("ix_" + table.removeprefix("record_") + "_")
            or re.fullmatch(r"ix_generatedUuid[0-9a-f]{32}", constraint)
        ):
            return "A record with these unique values already exists"
    return "Record could not be saved"
