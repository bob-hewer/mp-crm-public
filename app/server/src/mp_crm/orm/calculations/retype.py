"""Preserve materialized data and schedule a checked rebuild on a type change."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING

from sqlalchemy import delete, func, true, update

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.expression_state import template_revision
from mp_crm.core.execution.context import current_context
from mp_crm.core.execution.models import HandlerKey, JobRequest
from mp_crm.orm.calculations.deferred import (
    mark_pending,
    pending_calculations,
    rebuild_payload,
)
from mp_crm.orm.execution.enqueue import enqueue_job
from mp_crm.records.storage import (
    expression_revisions,
    expression_states,
    record_number_counters,
)

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.schema_change import ExpressionRetype
    from mp_crm.records.schema_plan import SchemaPlan


async def move_expression_state(
    connection: AsyncConnection, migration: ExpressionRetype
) -> None:
    for table in (expression_revisions, record_number_counters):
        await connection.execute(
            update(table)
            .where(table.c.field_id == migration.before.id)
            .values(field_id=migration.after.id)
        )
    await connection.execute(
        update(expression_states)
        .where(expression_states.c.field_id == migration.before.id)
        .values(
            field_id=migration.after.id,
            state=expression_states.c.state.op("||")(
                func.jsonb_build_object("retype_pending", true())
            ),
        )
    )
    await connection.execute(
        delete(pending_calculations).where(
            pending_calculations.c.field_id == migration.before.id
        )
    )


async def enqueue_expression_retypes(
    connection: AsyncConnection, plan: SchemaPlan
) -> None:
    targets = [
        (change.definition.key, item.after)
        for change in plan.changes
        for item in change.expression_retypes
    ]
    if not targets:
        return
    catalogue = CalculationCatalogue(plan.candidates)
    context = replace(current_context(), suppress_automation=True)
    for object_key, field in targets:
        template = catalogue.nodes[(object_key, field.key)].spec.template
        if template is None:
            raise AssertionError
        payload = rebuild_payload(catalogue, object_key, field.key, force=True)
        payload["fieldIdentity"] = str(field.id)
        payload["templateRevision"] = template_revision(template)
        queued = await enqueue_job(
            connection,
            JobRequest(
                HandlerKey("calculations.rebuild", 1),
                payload,
                context,
                idempotency_key=f"expression-retype:{field.id}",
            ),
        )
        await mark_pending(connection, catalogue, object_key, field.key, queued.job.id)
