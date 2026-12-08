"One atomic relation mutation: locks, version check, authorization, edges, versions."

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from mp_crm.core.identity.validation import validate_version
from mp_crm.orm.resource_constraints import require_section_kind
from mp_crm.presentation.entity_ui import task_context_enabled
from mp_crm.records.authorship import mutation_author
from mp_crm.records.errors import fail_conflict, fail_value
from mp_crm.records.field_editing import FieldAddress, RecordEditGate
from mp_crm.records.field_rules import RelationWriteScope, has_validation
from mp_crm.records.resource_booking import require_reservation_command
from mp_crm.records.task_completion import (
    PENDING_WORKFLOW_TASK_STATES,
    task_workflow_status,
)
from mp_crm.relations.booking_assignees import booking_assignee_changes
from mp_crm.relations.models import RelationChange
from mp_crm.relations.task_hierarchy import validate_task_parents
from mp_crm.relations.task_root_membership import root_membership_changes

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from uuid import UUID

    from mp_crm.calculations.i_runtime import ICalculationRuntime
    from mp_crm.core.contracts import IUnitOfWork
    from mp_crm.orm.crm_task_roots import CrmTaskRootRepository
    from mp_crm.orm.relations.repository import RelationRepository
    from mp_crm.pipelines.runtime import PipelineRuntime
    from mp_crm.records.field_validation import FieldValidation
    from mp_crm.records.models import RecordResult
    from mp_crm.relations.commands import RelationMutation
    from mp_crm.relations.models import RecordReference, RelationEndpoint
    from mp_crm.relations.replacements import RelationReplacement


@dataclass(frozen=True, slots=True)
class RelationPlan:
    endpoint: RelationEndpoint
    anchor: RecordResult
    removed: tuple[RecordReference, ...]
    added: tuple[RecordReference, ...]


def _validate_workflow_assignee(plan: RelationPlan) -> None:
    if (
        plan.endpoint.field == "assignee"
        and (plan.added or plan.removed)
        and task_workflow_status(plan.anchor) in PENDING_WORKFLOW_TASK_STATES
    ):
        fail_value("The waiting workflow controls this task's assignee")


def validate_task_context_links(
    endpoint: RelationEndpoint, added: tuple[RecordReference, ...]
) -> None:
    relation = endpoint.relation
    if not relation.spec.task_contexts or not added:
        return
    targets = (endpoint.anchor,) if endpoint.reverse else added
    if any(
        not task_context_enabled(relation.target(reference.object_key))
        for reference in targets
    ):
        fail_value("Enable tasks on the CRM object before linking a task to it")


@dataclass(frozen=True, slots=True)
class ReplacementBatch:
    anchor: RecordReference
    plans: tuple[RelationPlan, ...]
    locked: dict[RecordReference, RecordResult]


type RelationGuard = Callable[[RelationPlan], Awaitable[None]]


def changed_relation_fields(
    plans: tuple[RelationPlan, ...],
) -> dict[RecordReference, frozenset[str]]:
    fields: dict[RecordReference, set[str]] = {}
    for plan in plans:
        if not plan.removed and not plan.added:
            continue
        endpoint = plan.endpoint
        if endpoint.field is not None:
            fields.setdefault(endpoint.anchor, set()).add(endpoint.field)
        if (
            endpoint.relation.source.key == "Task"
            and endpoint.relation.spec.key == "lists"
            and plan.removed
        ):
            detached = plan.removed if endpoint.reverse else (endpoint.anchor,)
            for task in detached:
                fields.setdefault(task, set()).update(("boardId", "stageId"))
        for reference in plan.removed + plan.added:
            inverse = (
                endpoint.relation.spec.source_field
                if endpoint.reverse
                else endpoint.relation.spec.inverse_field(reference.object_key)
            )
            if inverse is not None:
                fields.setdefault(reference, set()).add(inverse)
    return {
        reference: frozenset(keys | {"updatedAt", "updatedBy", "version"})
        for reference, keys in fields.items()
    }


class RelationWriter:
    def __init__(  # noqa: PLR0913 - composed relation mutation collaborators
        self,
        uow: IUnitOfWork,
        repository: RelationRepository,
        calculations: ICalculationRuntime | None = None,
        *,
        editing: RecordEditGate | None = None,
        pipelines: PipelineRuntime | None = None,
        validation: FieldValidation | None = None,
        roots: CrmTaskRootRepository | None = None,
    ) -> None:
        self._uow = uow
        self._repository = repository
        self._calculations = calculations
        self._editing = editing
        self._pipelines = pipelines
        self._validation = validation
        self._roots = roots
        self._flush_root_dates: Callable[[UUID | None], Awaitable[None]] | None = None

    def configure_root_dates(
        self, callback: Callable[[UUID | None], Awaitable[None]]
    ) -> None:
        self._flush_root_dates = callback

    async def execute(
        self, mutation: RelationMutation, guard: RelationGuard
    ) -> RelationChange:
        async def apply() -> RelationChange:
            if self._calculations is not None:
                await self._calculations.lock()
            elif await self._repository.has_calculations():
                fail_value("Calculation-enabled relation writes require the runtime")
            self._validate(mutation)
            await self._repository.lock(mutation.endpoint.relation)
            plan, locked = await self._prepare(mutation)
            # A no-op still validates actor, source and requested target.
            await guard(plan)
            require_reservation_command(
                plan.endpoint.relation.source.key, plan.endpoint.relation.spec.key
            )
            if not mutation.initial:
                _validate_workflow_assignee(plan)
            require_section_kind(plan, locked)
            validate_task_context_links(plan.endpoint, plan.added)
            await validate_task_parents(self._repository, plan, locked)
            await self._editing_guard((plan,), mutation.actor_id)
            return await self._apply_change(mutation, plan, locked)

        return await self._uow.execute(apply)

    async def replace_all(
        self,
        replacements: tuple[RelationReplacement, ...],
        expected_version: int,
        guard: RelationGuard,
        *,
        preserve_anchor_version: bool,
        actor_id: UUID | None = None,
    ) -> RelationChange:
        """Apply several whole-field replacements with one lock/version boundary."""
        if not replacements:
            fail_value("A relation replacement batch cannot be empty")

        async def apply() -> RelationChange:
            validate_version(expected_version)
            await self._lock_calculations()
            batch = await self._prepare_replacements(replacements, expected_version)
            for plan in batch.plans:
                await guard(plan)
                require_reservation_command(
                    plan.endpoint.relation.source.key, plan.endpoint.relation.spec.key
                )
                _validate_workflow_assignee(plan)
                await validate_task_parents(self._repository, plan, batch.locked)
            await self._editing_guard(batch.plans, actor_id)
            return await self._apply_replacements(
                batch,
                preserve_anchor_version=preserve_anchor_version,
                actor_id=actor_id,
            )

        return await self._uow.execute(apply)

    async def _editing_guard(
        self, plans: tuple[RelationPlan, ...], actor: UUID | None
    ) -> None:
        if self._editing is None:
            return
        addresses: dict[str, FieldAddress] = {}
        for plan in plans:
            endpoint = plan.endpoint
            if endpoint.field:
                anchor = endpoint.anchor
                address = FieldAddress(
                    anchor.object_key, anchor.record_id, endpoint.field
                )
                addresses[address.key] = address
            for reference in plan.removed + plan.added:
                opposite = (
                    endpoint.relation.spec.source_field
                    if endpoint.reverse
                    else endpoint.relation.spec.inverse_field(reference.object_key)
                )
                if opposite:
                    address = FieldAddress(
                        reference.object_key, reference.record_id, opposite
                    )
                    addresses[address.key] = address
        await self._editing.check_many(actor, tuple(addresses.values()))

    async def _lock_calculations(self) -> None:
        if self._calculations is not None:
            await self._calculations.lock()
        elif await self._repository.has_calculations():
            fail_value("Calculation-enabled relation writes require the runtime")

    def _validate_replacements(
        self, replacements: tuple[RelationReplacement, ...]
    ) -> RecordReference:
        anchors = {item.endpoint.anchor for item in replacements}
        if len(anchors) != 1:
            fail_value("A relation replacement batch must have one anchor")
        seen_fields: set[str] = set()
        for item in replacements:
            field = item.endpoint.field
            if field is None or field in seen_fields:
                fail_value("Relation replacement fields must be unique and declared")
            seen_fields.add(field)
            if not item.endpoint.many and len(item.targets) > 1:
                fail_value("A to-one relation accepts at most one target")
            for target in (*item.targets, *(item.removed or ())):
                self._repository.pair(item.endpoint, target)
        return next(iter(anchors))

    async def _replacement_deltas(
        self, replacements: tuple[RelationReplacement, ...]
    ) -> tuple[
        tuple[
            RelationEndpoint,
            tuple[RecordReference, ...],
            tuple[RecordReference, ...],
        ],
        ...,
    ]:
        deltas: list[
            tuple[
                RelationEndpoint,
                tuple[RecordReference, ...],
                tuple[RecordReference, ...],
            ]
        ] = []
        for item in replacements:
            previous = set(await self._repository.current(item.endpoint))
            targets = set(item.targets)
            if item.removed is not None:
                targets = (previous - set(item.removed)) | targets
            elif previous and item.endpoint.many:
                # A full visible replacement must not silently unlink targets
                # hidden by their lifecycle state. Explicit deltas can remove one.
                active = set(
                    await self._repository.active_current(
                        item.endpoint, item.target_visibility
                    )
                )
                targets |= previous - active
            deltas.append(
                (
                    item.endpoint,
                    tuple(sorted(previous - targets)),
                    tuple(sorted(targets - previous)),
                )
            )
        return tuple(deltas)

    async def _prepare_replacements(
        self,
        replacements: tuple[RelationReplacement, ...],
        expected_version: int,
    ) -> ReplacementBatch:
        anchor_reference = self._validate_replacements(replacements)
        relations = {
            item.endpoint.relation.id: item.endpoint.relation for item in replacements
        }
        for relation_id in sorted(relations):
            await self._repository.lock(relations[relation_id])
        deltas = await self._replacement_deltas(replacements)
        for endpoint, _, targets in deltas:
            validate_task_context_links(endpoint, targets)
        removed = {item for _, values, _ in deltas for item in values}
        added = {item for _, _, values in deltas for item in values}
        references = {anchor_reference} | removed | added
        locked = await self._repository.lock_records(references, removed - added)
        anchor = locked[anchor_reference]
        if anchor.version != expected_version:
            fail_conflict("The relation anchor changed; read it again before saving")
        plans = tuple(
            RelationPlan(endpoint, anchor, gone, new) for endpoint, gone, new in deltas
        )
        return ReplacementBatch(anchor_reference, plans, locked)

    @staticmethod
    def _affected(batch: ReplacementBatch) -> set[RecordReference]:
        changed = {batch.anchor}
        for plan in batch.plans:
            changed.update(
                reference
                for reference in plan.removed + plan.added
                if plan.endpoint.reverse
                or plan.endpoint.relation.spec.inverse_field(reference.object_key)
                is not None
            )
        return changed

    async def _apply_replacements(
        self,
        batch: ReplacementBatch,
        *,
        preserve_anchor_version: bool,
        actor_id: UUID | None,
    ) -> RelationChange:
        anchor = batch.locked[batch.anchor]
        if not any(plan.removed or plan.added for plan in batch.plans):
            shown = (
                (await self._calculations.read((anchor,)))[0]
                if self._calculations is not None
                else anchor
            )
            return RelationChange(shown, changed=False)
        for plan in batch.plans:
            await self._repository.change_many(plan.endpoint, plan.removed, add=False)
            await self._repository.change_many(plan.endpoint, plan.added, add=True)
        derived = await root_membership_changes(
            batch.plans, self._roots, self._repository, self._pipelines
        )
        await self._repository.require_assignment_capacity(batch.plans)
        derived += await booking_assignee_changes(batch.plans, self._repository)
        batch = replace(batch, plans=(*batch.plans, *derived))
        changed = self._affected(batch) | {plan.endpoint.anchor for plan in derived}
        await self._validate_pipelines(
            changed - ({batch.anchor} if preserve_anchor_version else set()), actor_id
        )
        await self._validate_fields(
            batch.plans, actor_id, batch.anchor if preserve_anchor_version else None
        )
        updated = await self._repository.bump_many(
            changed - ({batch.anchor} if preserve_anchor_version else set()),
            actor_id=mutation_author(actor_id),
        )
        result = updated.get(batch.anchor, anchor)
        if self._calculations is not None:
            await self._calculations.changed(
                frozenset(changed),
                frozenset(changed),
                changed_fields=changed_relation_fields(batch.plans),
            )
            result = await self._repository.record(batch.anchor)
            result = (await self._calculations.read((result,)))[0]
        if self._flush_root_dates is not None:
            await self._flush_root_dates(actor_id)
        return RelationChange(
            result,
            changed=True,
            changed_fields=changed_relation_fields(batch.plans).get(
                batch.anchor, frozenset()
            ),
        )

    def _validate(self, mutation: RelationMutation) -> None:
        validate_version(mutation.expected_version)
        if mutation.operation not in {"link", "unlink", "set"}:
            fail_value("Unsupported relation operation")
        if mutation.operation != "set" and mutation.target is None:
            fail_value("link/unlink require a target record")
        if mutation.target is not None:
            self._repository.pair(mutation.endpoint, mutation.target)

    async def _delta(
        self, mutation: RelationMutation
    ) -> tuple[tuple[RecordReference, ...], tuple[RecordReference, ...]]:
        endpoint, target = mutation.endpoint, mutation.target
        removed: tuple[RecordReference, ...] = ()
        added: tuple[RecordReference, ...] = ()
        if mutation.operation == "set":
            previous = await self._repository.current_to_one(endpoint)
            if previous != target:
                removed = () if previous is None else (previous,)
                added = () if target is None else (target,)
        elif target is not None:
            exists = await self._repository.contains(endpoint, target)
            if mutation.operation == "link" and not exists:
                added = (target,)
            if mutation.operation == "unlink" and exists:
                removed = (target,)
        return removed, added

    async def _prepare(
        self, mutation: RelationMutation
    ) -> tuple[RelationPlan, dict[RecordReference, RecordResult]]:
        removed, added = await self._delta(mutation)
        endpoint = mutation.endpoint
        references = set(removed + added) | {endpoint.anchor}
        if mutation.target is not None:
            references.add(mutation.target)
        locked = await self._repository.lock_records(
            references, set(removed) - set(added)
        )
        anchor = locked[endpoint.anchor]
        if anchor.version != mutation.expected_version:
            fail_conflict("The relation anchor changed; read it again before saving")
        return RelationPlan(endpoint, anchor, removed, added), locked

    async def _apply_change(
        self,
        mutation: RelationMutation,
        plan: RelationPlan,
        locked: dict[RecordReference, RecordResult],
    ) -> RelationChange:
        endpoint, anchor = plan.endpoint, plan.anchor
        if not plan.removed and not plan.added:
            shown = (
                (await self._calculations.read((anchor,)))[0]
                if self._calculations is not None
                else anchor
            )
            return RelationChange(shown, changed=False)
        await self._repository.change_many(endpoint, plan.removed, add=False)
        await self._repository.change_many(endpoint, plan.added, add=True)
        derived = await root_membership_changes(
            (plan,), self._roots, self._repository, self._pipelines
        )
        await self._repository.require_assignment_capacity((plan,))
        mirrors = await booking_assignee_changes((plan,), self._repository)
        changed = {endpoint.anchor} | {mirror.endpoint.anchor for mirror in mirrors}
        for extra in derived:
            changed.update((extra.endpoint.anchor, *extra.added, *extra.removed))
        changed.update(
            reference
            for reference in plan.removed + plan.added
            if endpoint.reverse
            or endpoint.relation.spec.inverse_field(reference.object_key) is not None
        )
        result = await self._bump(mutation, changed, locked)
        await self._validate_pipelines(
            changed - ({endpoint.anchor} if mutation.initial else set()),
            mutation.actor_id,
        )
        await self._validate_fields(
            (plan, *derived, *mirrors),
            mutation.actor_id,
            endpoint.anchor if mutation.initial else None,
        )
        if self._calculations is not None:
            await self._calculations.changed(
                frozenset(changed),
                frozenset(changed),
                changed_fields=changed_relation_fields((plan, *derived, *mirrors)),
            )
            result = await self._repository.record(endpoint.anchor)
            result = (await self._calculations.read((result,)))[0]
        if self._flush_root_dates is not None:
            await self._flush_root_dates(mutation.actor_id)
        return RelationChange(result, changed=True)

    async def _validate_fields(
        self,
        plans: tuple[RelationPlan, ...],
        actor: UUID | None,
        composed_anchor: RecordReference | None,
    ) -> None:
        # A composed record write validates its anchor after merging scalar and
        # relation changes. Standalone and inverse-side edits share this check.
        definitions = {
            target.key: target
            for plan in plans
            for target in (
                plan.endpoint.relation.source,
                *plan.endpoint.relation.targets,
            )
            if has_validation(target)
        }
        if not definitions:
            return
        for reference, keys in changed_relation_fields(plans).items():
            definition = definitions.get(reference.object_key)
            if definition is None or reference == composed_anchor:
                continue
            if self._validation is None:
                fail_value(
                    "Dynamic field validation requires the record validation runtime"
                )
            current = await self._repository.record(reference, archived=True)
            if current.deleted_at is None:
                inverse_fields: dict[str, str] = {}
                for plan in plans:
                    if plan.endpoint.field and reference in plan.removed + plan.added:
                        opposite = (
                            plan.endpoint.relation.spec.source_field
                            if plan.endpoint.reverse
                            else plan.endpoint.relation.spec.inverse_field(
                                reference.object_key
                            )
                        )
                        if opposite:
                            inverse_fields[opposite] = plan.endpoint.field
                await self._validation.validate(
                    actor,
                    definition,
                    current,
                    {},
                    links=RelationWriteScope(
                        keys, edges_only=True, inverse=inverse_fields
                    ),
                )

    async def _validate_pipelines(
        self, references: set[RecordReference], actor: UUID | None
    ) -> None:
        if self._pipelines is not None:
            for reference in sorted(references):
                await self._pipelines.validate_current(
                    await self._repository.record(reference, lock=True),
                    mutation_author(actor),
                )

    async def _bump(
        self,
        mutation: RelationMutation,
        changed: set[RecordReference],
        locked: dict[RecordReference, RecordResult],
    ) -> RecordResult:
        anchor = mutation.endpoint.anchor
        updated = await self._repository.bump_many(
            changed - ({anchor} if mutation.initial else set()),
            actor_id=mutation_author(mutation.actor_id),
        )
        return updated.get(anchor, locked[anchor])
