"""Keep direct CRM tasks under the owner's root within their relation mutation."""

from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import replace
from typing import TYPE_CHECKING

from mp_crm.records.errors import fail_value
from mp_crm.relations.models import RecordReference

if TYPE_CHECKING:
    from collections.abc import Generator
    from uuid import UUID

    from mp_crm.orm.crm_task_roots import CrmTaskRootRepository
    from mp_crm.orm.relations.repository import RelationRepository
    from mp_crm.pipelines.runtime import PipelineRuntime
    from mp_crm.relations.writer import RelationPlan


_PLACED = ContextVar("crm_branch_placement", default=frozenset["UUID"]())


@contextmanager
def placing_crm_task(task: UUID) -> Generator[None]:
    token = _PLACED.set(_PLACED.get() | {task})
    try:
        yield
    finally:
        _PLACED.reset(token)


async def root_membership_changes(
    plans: tuple[RelationPlan, ...],
    roots: CrmTaskRootRepository | None,
    relations: RelationRepository,
    runtime: PipelineRuntime | None,
) -> tuple[RelationPlan, ...]:
    if not roots or not runtime:
        return ()
    touched = await _touched_children(plans, roots, relations)
    result: list[RelationPlan] = []
    for child in sorted(touched):
        context = await relations.endpoint("Task", "contexts", child, reverse=False)
        parent = await relations.endpoint("Task", "parent", child, reverse=False)
        old = await relations.current_to_one(parent)
        owners = await relations.current(context)
        if len(owners) > 1:
            fail_value("A task can have only one CRM owner")
        if child.record_id not in _PLACED.get():
            await _require_consistent_branch(child, old, owners, relations)
        if (
            child.record_id not in _PLACED.get()
            and any(
                plan.endpoint.relation.spec.key == "lists" and plan.removed
                for plan in plans
            )
            and owners
        ):
            fail_value("Use the CRM move command to change list and owner together")
        if old and not await roots.source(old.record_id):
            continue
        selected = await _managed_parent(owners, roots, runtime)
        if selected is not None and child.record_id not in _PLACED.get():
            lists = await relations.endpoint("Task", "lists", child, reverse=False)
            if await relations.current(lists):
                fail_value(
                    "Use the CRM move command to attach a listed task to a stage record"
                )
        if selected == old:
            continue
        await relations.lock(parent.relation)
        locked = await relations.record(child, lock=True)
        removed, added = (old,) if old else (), (selected,) if selected else ()
        # Managed roots cannot have parents themselves; attaching never creates a cycle.
        await relations.change_many(parent, removed, add=False)
        await relations.change_many(parent, added, add=True)
        result.append(
            replace(
                plans[0], endpoint=parent, anchor=locked, removed=removed, added=added
            )
        )
    return tuple(result)


async def _require_consistent_branch(
    child: RecordReference,
    parent: RecordReference | None,
    owners: tuple[RecordReference, ...],
    relations: RelationRepository,
) -> None:
    ids = (child.record_id, parent.record_id) if parent else (child.record_id,)
    locations = await relations.task_locations(ids)
    if parent and locations[parent.record_id][0] == "crm":
        context = await relations.endpoint("Task", "contexts", parent, reverse=False)
        if set(owners) != set(await relations.current(context)):
            fail_value("A CRM subtask must share its parent's record")
    if locations[child.record_id][0] == "crm":
        children = await relations.endpoint("Task", "parent", child, reverse=True)
        if await relations.current(children):
            fail_value(
                "Use the CRM branch move command to change the owner of a branch"
            )


async def _managed_parent(
    owners: tuple[RecordReference, ...],
    roots: CrmTaskRootRepository,
    runtime: PipelineRuntime,
) -> RecordReference | None:
    if not owners:
        return None
    owner = owners[0]
    task_id = await roots.task_id(owner.record_id)
    if task_id and await roots.active_owner(owner, runtime.store):
        return RecordReference("Task", task_id)
    return None


async def _touched_children(
    plans: tuple[RelationPlan, ...],
    roots: CrmTaskRootRepository,
    relations: RelationRepository,
) -> set[RecordReference]:
    touched: set[RecordReference] = set()
    for plan in plans:
        endpoint = plan.endpoint
        if endpoint.relation.source.key != "Task" or endpoint.relation.spec.key not in {
            "contexts",
            "parent",
            "lists",
        }:
            continue
        for ref in (*plan.removed, *plan.added):
            child, target = relations.pair(endpoint, ref)
            if (
                endpoint.relation.spec.key == "parent"
                and child.record_id not in _PLACED.get()
            ):
                locations = await relations.task_locations(
                    (child.record_id, target.record_id)
                )
                if any(location[0] == "crm" for location in locations.values()):
                    fail_value("Use the CRM branch move command to change this parent")
            owner = await roots.source(child.record_id)
            if owner:
                if (
                    endpoint.relation.spec.key != "contexts"
                    or target != owner
                    or ref in plan.removed
                ):
                    fail_value(
                        "A CRM root task must remain attached to its owning record"
                    )
            elif endpoint.relation.spec.key == "contexts":
                touched.add(child)
    return touched
