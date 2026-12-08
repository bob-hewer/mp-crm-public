"""Authorized relation API; owners and group assignment use the same typed edges."""

from contextlib import nullcontext
from dataclasses import replace
from uuid import UUID

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError, PolicyConflictError
from mp_crm.core.access.model_revision import require_model_revision
from mp_crm.core.access.models import RecordPage, RecordQuery
from mp_crm.core.access.record_values import RelationValueChange
from mp_crm.core.access.relation_access import ownership_endpoint, require_endpoint_read
from mp_crm.core.access.relation_ports import RelationPorts
from mp_crm.core.access.relation_request import (
    RelationAddress,
    RelationReadSelection,
    RelationRequest,
)
from mp_crm.core.access.relation_target import relation_target_key
from mp_crm.core.access.unique_candidates import unique_candidate_plans
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.presentation.entity_ui import task_context_enabled
from mp_crm.records.errors import (
    LocalizedValidationError,
    RequiredFieldError,
    fail_value,
)
from mp_crm.records.models import RecordResult
from mp_crm.records.selection import (
    RelatedTo,
    RelatedToBatch,
    RelationCandidates,
    RowVisibility,
)
from mp_crm.relations.commands import RelationMutation
from mp_crm.relations.models import (
    RecordReference,
    RelationChange,
    RelationEndpoint,
)
from mp_crm.relations.replacements import RelationReplacement, replacement_from_value
from mp_crm.relations.task_root_membership import placing_crm_task
from mp_crm.relations.writer import RelationPlan

MAX_RELATION_PREVIEWS = 50


MAX_LABEL_RECORD_IDS = 100


def _tag_target_visibility(
    decision: RecordDecision, endpoint: RelationEndpoint
) -> RowVisibility | None:
    if not endpoint.reverse and endpoint.relation.spec.target == "Tag":
        return replace(decision, definition=endpoint.relation.target("Tag")).visibility(
            "read"
        )
    return None


class AuthorizedRelations:
    def __init__(self, ports: RelationPorts) -> None:
        self._uow = ports.uow
        self._authorization = ports.authorization
        self._scope = ports.scope
        self._repository = ports.repository
        self._writer = ports.writer
        self._queries = ports.queries
        self._values = ports.values

    async def initialize_record_values(
        self, change: RelationValueChange, crm_object: str | None
    ) -> RecordResult:
        if crm_object and (
            change.record.object_key != "Task" or change.values.get("lists")
        ):
            fail_value("Choose one task destination list")
        if change.record.object_key == "Task":
            crm_object = await self._child_crm_destination(
                change.decision, change.values, change.record.id, crm_object
            )
        with placing_crm_task(change.record.id) if crm_object else nullcontext():
            result = await self.replace_record_values(change)
        if crm_object:
            await self.place_in_crm_list(change.actor_id, change.record.id, crm_object)
        return result.anchor

    async def _child_crm_destination(
        self,
        task: RecordDecision,
        values: dict[str, object],
        new_task: UUID,
        requested: str | None,
    ) -> str | None:
        """Inherit and validate CRM ownership under the parent lock."""
        if values.get("parent") is None:
            return requested
        graph = await self._repository.graph()
        anchor = RecordReference("Task", new_task)
        parent_edge = RelationEndpoint(graph.get("Task", "parent"), anchor)
        parent = replacement_from_value(parent_edge, values["parent"]).targets[0]
        await self._repository.lock(parent_edge.relation)
        await self._scope.require(task, parent.record_id, "read", lock=True)
        kind, list_id, crm_id, _ = await self._repository.task_location(
            parent.record_id
        )
        if kind != "crm":
            if requested is not None:
                fail_value("The parent task belongs to a different task list")
            if kind == "list" and list_id is not None and "lists" not in values:
                values["lists"] = [str(list_id)]
            return None
        contexts = graph.get("Task", "contexts")
        target = next((item for item in contexts.targets if item.id == crm_id), None)
        if target is None or (requested is not None and requested != target.key):
            fail_value("The parent task belongs to a different CRM object")
        if values.get("lists"):
            fail_value("A CRM subtask must belong to its parent's list")
        await self._inherit_crm_links(
            RelationEndpoint(contexts, parent),
            RelationEndpoint(contexts, anchor),
            values,
        )
        return target.key

    async def _inherit_crm_links(
        self,
        parent: RelationEndpoint,
        child: RelationEndpoint,
        values: dict[str, object],
    ) -> None:
        owners = await self._repository.current(parent)
        if len(owners) > 1:
            fail_value("Choose a single CRM owner for the parent task")
        if "contexts" in values:
            supplied = replacement_from_value(child, values["contexts"])
            if set(supplied.targets) != set(owners):
                fail_value("A CRM subtask must share its parent's record")
        elif owners:
            values["contexts"] = [
                {"objectKey": owner.object_key, "recordId": str(owner.record_id)}
                for owner in owners
            ]

    async def place_in_crm_list(self, actor: UUID, task_id: UUID, key: str) -> None:
        graph = await self._repository.graph()
        target = graph.get("Task", "contexts").target(key)
        if not task_context_enabled(target):
            fail_value("This CRM object has no task list")
        (await self._authorization.resolve(actor, key)).require("read")
        endpoint = await self._repository.endpoint(
            "Task", "contexts", RecordReference("Task", task_id), reverse=False
        )
        if any(
            ref.object_key != key for ref in await self._repository.current(endpoint)
        ):
            fail_value("The owning CRM record must belong to the selected object")
        await self._repository.set_task_location(task_id, "crm", target.id)

    async def field_value(
        self,
        actor: UUID,
        object_key: str,
        record_id: UUID,
        field: str,
        *,
        trash: bool = False,
    ) -> object:
        """Read complete authorized membership without loading target labels."""
        return await self._values.field_value(
            actor, object_key, record_id, field, trash=trash
        )

    async def previews(
        self,
        actor_id: UUID,
        addresses: tuple[RelationAddress, ...],
        related_object: str,
    ) -> dict[UUID, RecordPage]:
        """Bounded table previews under the same endpoint/row/field ACL as a page."""
        if len(addresses) > MAX_RELATION_PREVIEWS:
            fail_value("At most 50 relation previews may be requested")

        async def operation() -> dict[UUID, RecordPage]:
            groups: dict[tuple[str, str, bool, str], list[RelationAddress]] = {}
            for address in addresses:
                groups.setdefault(
                    (
                        address.source,
                        address.key,
                        address.reverse,
                        address.anchor.object_key,
                    ),
                    [],
                ).append(address)
            result: dict[RelationAddress, RecordPage] = {}
            for group in groups.values():
                pages = await self._preview_group(
                    actor_id, tuple(group), related_object
                )
                result.update(
                    {address: pages[address.anchor.record_id] for address in group}
                )
            return {address.anchor.record_id: result[address] for address in addresses}

        return await self._uow.execute(operation, read=True)

    async def _preview_group(
        self,
        actor: UUID,
        addresses: tuple[RelationAddress, ...],
        related_object: str,
    ) -> dict[UUID, RecordPage]:
        first = addresses[0]
        decision = await self._authorization.resolve(
            actor, first.anchor.object_key, reference=True
        )
        decision.require("read")
        endpoint = await self._repository.endpoint(
            first.source, first.key, first.anchor, reverse=first.reverse
        )
        self._require_endpoint_read(decision, endpoint)
        target_key = relation_target_key(endpoint, related_object)
        anchors = tuple(dict.fromkeys(address.anchor for address in addresses))
        await self._queries.require_readable_anchors(
            decision, tuple(anchor.record_id for anchor in anchors)
        )
        return await self._queries.related_labels_batch(
            decision,
            target_key,
            RelatedToBatch(endpoint.relation, anchors, endpoint.reverse),
        )

    @staticmethod
    def _require_endpoint_read(
        decision: RecordDecision, endpoint: RelationEndpoint
    ) -> None:
        require_endpoint_read(decision, endpoint)

    async def _endpoint(
        self,
        actor_id: UUID,
        address: RelationAddress,
        *,
        model_revision: str | None = None,
    ) -> RelationEndpoint:
        source, key, anchor, reverse = (
            address.source,
            address.key,
            address.anchor,
            address.reverse,
        )
        anchor_decision = await self._authorization.resolve(
            actor_id, anchor.object_key, reference=True
        )
        anchor_decision.require("read")
        if model_revision is not None:
            require_model_revision(anchor_decision, model_revision)
        endpoint = await self._repository.endpoint(source, key, anchor, reverse=reverse)
        self._require_endpoint_read(anchor_decision, endpoint)
        return endpoint

    async def _read_anchor(
        self, actor_id: UUID, endpoint: RelationEndpoint
    ) -> RecordDecision:
        decision = await self._authorization.resolve(
            actor_id, endpoint.anchor.object_key, reference=True
        )
        await self._queries.require_readable_anchors(
            decision, (endpoint.anchor.record_id,)
        )
        self._require_endpoint_read(decision, endpoint)
        return decision

    async def page(  # noqa: PLR0913 - one relation read address and selection contract
        self,
        actor_id: UUID,
        address: RelationAddress,
        query: RecordQuery,
        *,
        related_object: str | None = None,
        record_ids: tuple[UUID, ...] | None = None,
        selection: RelationReadSelection | None = None,
    ) -> RecordPage:
        if record_ids is not None and len(record_ids) > MAX_LABEL_RECORD_IDS:
            fail_value("Relation label selection requires at most 100 record IDs")
        anchor, reverse = address.anchor, address.reverse

        async def operation() -> RecordPage:
            endpoint = await self._endpoint(actor_id, address)
            decision = await self._read_anchor(actor_id, endpoint)
            target_key = relation_target_key(endpoint, related_object)
            selected_ids = record_ids
            if selection is not None:
                require_model_revision(decision, selection.model_revision)
                if decision.policy.revision != selection.policy_revision:
                    raise PolicyConflictError
                if not endpoint.many and len(set(selection.record_ids)) > 1:
                    fail_value(
                        "A to-one relation accepts at most one selected reference"
                    )
                await self._queries.require_version(
                    decision, anchor.record_id, selection.expected_version
                )
                selected_ids = tuple(dict.fromkeys(selection.record_ids))
            related = RelatedTo(endpoint.relation, anchor, reverse)
            if endpoint.relation.spec.task_contexts:
                result = await self._queries.page(
                    actor_id,
                    target_key,
                    query,
                    related=related,
                    record_ids=selected_ids,
                )
            else:
                result = await self._queries.related_labels(
                    decision,
                    target_key,
                    query,
                    related,
                    record_ids=selected_ids,
                    selected=selection is not None,
                )
            if selection is not None:
                await self._queries.require_version(
                    decision, anchor.record_id, selection.expected_version
                )
            return result

        return await self._uow.execute(operation, read=True)

    async def candidates(  # noqa: PLR0913 - one picker address and selection transport
        self,
        actor_id: UUID,
        address: RelationAddress,
        query: RecordQuery,
        *,
        related_object: str | None = None,
        selected: tuple[RecordReference, ...] = (),
        selected_ids: tuple[UUID, ...] | None = None,
    ) -> RecordPage:
        """Read selectable records under anchor, field and target authorization."""

        async def operation() -> RecordPage:
            endpoint = await self._endpoint(actor_id, address)
            decision = await self._read_anchor(actor_id, endpoint)
            ownership = ownership_endpoint(endpoint)
            if ownership and endpoint.reverse:
                fail_value("Ownership must use its canonical source endpoint")
            action = "assign" if ownership else "relate"
            await self._scope.require(decision, endpoint.anchor.record_id, action)
            await self._scope.require(decision, endpoint.anchor.record_id, "update")
            field = endpoint.field
            if (
                field is None
                or not decision.field_writable(field, "update")
                or not decision.definition.field(field).potentially_editable
            ):
                raise AccessDeniedError
            target_key = relation_target_key(endpoint, related_object)
            return await self._queries.page(
                actor_id,
                target_key,
                query,
                reference=True,
                minimal=True,
                related=RelationCandidates(
                    endpoint,
                    selected
                    if selected_ids is None
                    else tuple(
                        RecordReference(target_key, item) for item in selected_ids
                    ),
                ),
            )

        return await self._uow.execute(operation, read=True)

    async def filter_candidates(
        self,
        actor_id: UUID,
        object_key: str,
        field_key: str,
        related_object: str,
        query: RecordQuery,
    ) -> RecordPage:
        """Read reference values for a readable filter without assignment rights."""

        async def operation() -> RecordPage:
            decision = await self._authorization.resolve(
                actor_id, object_key, reference=True
            )
            decision.require("read")
            if not decision.query_field_readable(field_key):
                raise AccessDeniedError
            graph = await self._repository.graph()
            relation = graph.endpoint(object_key, field_key)
            reverse = not (
                relation.source.key == object_key
                and relation.spec.source_field == field_key
            )
            endpoint = RelationEndpoint(
                relation, RecordReference(object_key, UUID(int=0)), reverse
            )
            target = relation_target_key(endpoint, related_object)
            return await self._queries.page(
                actor_id, target, query, reference=True, minimal=True
            )

        return await self._uow.execute(operation, read=True)

    async def draft_candidates(  # noqa: PLR0913 - explicit draft picker address and query
        self,
        actor_id: UUID,
        object_key: str,
        field_key: str,
        related_object: str,
        query: RecordQuery,
        *,
        selected: tuple[RecordReference, ...] = (),
        selected_ids: tuple[UUID, ...] | None = None,
        unique_context: dict[str, object] | None = None,
        allowed_ids: tuple[UUID, ...] | None = None,
    ) -> RecordPage:
        """Authorize a picker before an anchor exists; never bypass target ACL."""

        async def operation() -> RecordPage:
            decision, endpoint, target = await self._draft_endpoint(
                actor_id, object_key, field_key, related_object
            )
            return await self._queries.page(
                actor_id,
                target,
                query,
                reference=allowed_ids is None,
                record_ids=allowed_ids,
                minimal=True,
                related=RelationCandidates(
                    endpoint,
                    selected
                    if selected_ids is None
                    else tuple(RecordReference(target, item) for item in selected_ids),
                    unique_candidate_plans(decision, field_key, unique_context),
                ),
            )

        return await self._uow.execute(operation, read=True)

    async def _draft_endpoint(
        self, actor: UUID, object_key: str, field_key: str, related_object: str
    ) -> tuple[RecordDecision, RelationEndpoint, str]:
        decision = await self._authorization.resolve(actor, object_key)
        decision.require("create")
        if not decision.field_writable(field_key, "create"):
            raise AccessDeniedError
        graph = await self._repository.graph()
        relation = graph.endpoint(object_key, field_key)
        reverse = not (
            relation.source.key == object_key
            and relation.spec.source_field == field_key
        )
        endpoint = RelationEndpoint(
            relation, RecordReference(object_key, UUID(int=0)), reverse
        )
        return decision, endpoint, relation_target_key(endpoint, related_object)

    async def draft_page(  # noqa: PLR0913 - explicit draft field proof and query
        self,
        actor: UUID,
        object_key: str,
        field_key: str,
        related_object: str,
        query: RecordQuery,
        record_ids: tuple[UUID, ...],
        *,
        model_revision: str,
        policy_revision: int,
    ) -> RecordPage:
        async def operation() -> RecordPage:
            decision, endpoint, target = await self._draft_endpoint(
                actor, object_key, field_key, related_object
            )
            self._require_endpoint_read(decision, endpoint)
            require_model_revision(decision, model_revision)
            if decision.policy.revision != policy_revision:
                raise PolicyConflictError
            if not endpoint.many and len(set(record_ids)) > 1:
                fail_value("A to-one relation accepts at most one selected reference")
            return await self._queries.page(
                actor,
                target,
                query,
                reference=True,
                record_ids=tuple(dict.fromkeys(record_ids)),
                minimal=True,
            )

        return await self._uow.execute(operation, read=True)

    async def _authorize_plan(
        self,
        actor_id: UUID,
        plan: RelationPlan,
        requested: RecordReference | None,
    ) -> None:
        endpoint = plan.endpoint
        decision = await self._read_anchor(actor_id, endpoint)
        ownership = ownership_endpoint(endpoint)
        if ownership and endpoint.reverse:
            fail_value("Ownership must be changed from its canonical source endpoint")
        action = "assign" if ownership else "relate"
        await self._scope.require(decision, endpoint.anchor.record_id, action)
        await self._scope.require(decision, endpoint.anchor.record_id, "update")
        if endpoint.field is None:
            fail_value("Inverse mutation requires a declared targetField")
        if (
            not decision.field_writable(endpoint.field, "update")
            or not decision.definition.field(endpoint.field).potentially_editable
        ):
            raise AccessDeniedError
        others = set(plan.removed + plan.added)
        if requested is not None:
            others.add(requested)
        await self._guard_targets(actor_id, plan, others)

    async def _guard_targets(
        self,
        actor_id: UUID,
        plan: RelationPlan,
        others: set[RecordReference],
    ) -> None:
        endpoint = plan.endpoint
        groups: dict[tuple[str, bool], list[UUID]] = {}
        for reference in sorted(others):
            archived = reference in plan.removed and reference not in plan.added
            groups.setdefault((reference.object_key, archived), []).append(
                reference.record_id
            )
        for (object_key, archived), record_ids in groups.items():
            other = await self._authorization.resolve(
                actor_id, object_key, reference=True
            )
            field = (
                endpoint.relation.spec.source_field
                if endpoint.reverse
                else endpoint.relation.spec.inverse_field(object_key)
            )
            if field is not None:
                await self._scope.require_many(
                    other, tuple(record_ids), "update", archived=archived
                )
                if not other.field_writable(field, "update", via_inverse=True):
                    raise AccessDeniedError
            elif other.definition.persistence == "physical":
                await self._scope.require_many(
                    other, tuple(record_ids), "relate", archived=archived
                )
            else:
                await self._scope.require_many(
                    other, tuple(record_ids), archived=archived
                )

    async def mutate(
        self, actor_id: UUID, command: RelationRequest, *, standalone: bool = False
    ) -> RelationChange:
        address = command.address
        anchor = address.anchor
        expected_version, model_revision, operation, target = (
            command.expected_version,
            command.model_revision,
            command.operation,
            command.target,
        )

        async def apply() -> RelationChange:
            endpoint = await self._endpoint(
                actor_id, address, model_revision=model_revision
            )
            # Check rights before locking/reading requested target identities.
            decision = await self._read_anchor(actor_id, endpoint)
            await self._scope.require(
                decision,
                anchor.record_id,
                "assign" if ownership_endpoint(endpoint) else "relate",
            )
            await self._scope.require(decision, anchor.record_id, "update")
            if target is not None:
                other = await self._authorization.resolve(
                    actor_id, target.object_key, reference=True
                )
                await self._scope.require(
                    other, target.record_id, "read", archived=operation == "unlink"
                )

            async def guard(plan: RelationPlan) -> None:
                await self._authorize_plan(actor_id, plan, target)
                if standalone and plan.removed:
                    await self._require_remaining_links(plan)

            # Ownership transfer may remove access. Do not return newly hidden record
            # fields.
            change = await self._writer.execute(
                RelationMutation(
                    endpoint,
                    expected_version,
                    operation,
                    target,
                    actor_id=actor_id,
                ),
                guard,
            )
            return replace(
                change,
                anchor=replace(change.anchor, model_revision=model_revision),
            )

        return await self._uow.execute(apply)

    async def _require_remaining_links(self, plan: RelationPlan) -> None:
        # The database checks required edges at transaction commit so composed
        # writes can replace them later. A standalone command has its final delta.
        endpoint = plan.endpoint
        field = endpoint.field
        if field is None:
            return
        if (
            endpoint.definition.field(field).always_required
            and not plan.added
            and set(await self._repository.current(endpoint)) <= set(plan.removed)
        ):
            raise RequiredFieldError(field, relation=True, empty=True)
        for previous in plan.removed:
            opposite = RelationEndpoint(
                endpoint.relation, previous, not endpoint.reverse
            )
            other_field = opposite.field
            if (
                other_field is not None
                and opposite.definition.field(other_field).always_required
                and set(await self._repository.current(opposite)) <= {endpoint.anchor}
            ):
                key = "apiValidationRequiredInverseRelation"
                reason = "The related record requires this link"
                raise LocalizedValidationError(
                    key,
                    reason,
                    field=field,
                )

    async def expand_record_deltas(
        self,
        decision: RecordDecision,
        record: RecordResult,
        values: dict[str, object],
    ) -> dict[str, object]:
        """Resolve visible candidate values before normal rules/options/pipelines.

        The original delta remains the final write intent; hidden/unseen edges
        are merged under the relation writer's existing lock.
        """
        result = dict(values)
        deltas = [
            (key, value)
            for key, value in values.items()
            if decision.definition.field(key).type == "relation_many"
            and is_string_object(value)
        ]
        if not deltas:
            return result
        graph = await self._repository.graph()
        anchor = RecordReference(record.object_key, record.id)
        for key, value in deltas:
            relation = graph.endpoint(record.object_key, key)
            reverse = not (
                relation.source.key == record.object_key
                and relation.spec.source_field == key
            )
            endpoint = RelationEndpoint(relation, anchor, reverse=reverse)
            if relation.spec.task_contexts and reverse:
                self._require_endpoint_read(decision, endpoint)
            replacement = replacement_from_value(endpoint, value, allow_delta=True)
            active = set(
                await self._repository.active_current(
                    endpoint, _tag_target_visibility(decision, endpoint)
                )
            )
            active.difference_update(replacement.removed or ())
            active.update(replacement.targets)
            result[key] = [
                {"objectKey": item.object_key, "recordId": str(item.record_id)}
                if endpoint.polymorphic
                else str(item.record_id)
                for item in sorted(active)
            ]
        return result

    async def replace_record_values(
        self, command: RelationValueChange
    ) -> RelationChange:
        """Replace several inline relation values inside the caller's transaction."""
        actor_id, decision, record, values = (
            command.actor_id,
            command.decision,
            command.record,
            command.values,
        )
        if not values:
            return RelationChange(record, changed=False)
        graph = await self._repository.graph()
        anchor = RecordReference(record.object_key, record.id)
        replacements: list[RelationReplacement] = []
        requested: dict[str, tuple[RecordReference, ...]] = {}
        for field_key, value in values.items():
            relation = graph.endpoint(record.object_key, field_key)
            reverse = not (
                relation.source.key == record.object_key
                and relation.spec.source_field == field_key
            )
            endpoint = RelationEndpoint(relation, anchor, reverse=reverse)
            if relation.spec.task_contexts and reverse:
                self._require_endpoint_read(decision, endpoint)
            replacement = replacement_from_value(
                endpoint, value, allow_delta=command.action == "update"
            )
            replacements.append(
                replace(
                    replacement,
                    target_visibility=_tag_target_visibility(decision, endpoint),
                )
            )
            # Existing edges have already been authorized through the readable
            # source field. Recheck actual changes and every explicit delta item,
            # including idempotent additions/removals; never require target read
            # again merely to preserve an untouched restricted reference.
            requested[field_key] = (
                replacement.targets + replacement.removed
                if replacement.removed is not None
                else ()
            )

        async def guard(plan: RelationPlan) -> None:
            field = plan.endpoint.field
            if field is None:
                fail_value("Inline relation replacement requires a declared field")
            action = command.action
            if (
                not decision.field_writable(field, action)
                or not decision.definition.field(field).potentially_editable
            ):
                raise AccessDeniedError
            if command.action == "update":
                await self._scope.require(decision, record.id, "update")
                await self._scope.require(
                    decision,
                    record.id,
                    "assign" if ownership_endpoint(plan.endpoint) else "relate",
                )
            elif ownership_endpoint(plan.endpoint):
                # Automatic self-owner uses initialize_owner. Explicit owner/group
                # selection requires the same assignment grant as later edits.
                decision.require("assign")
            await self._guard_targets(
                actor_id,
                plan,
                set(plan.removed + plan.added + requested[field]),
            )

        return await self._writer.replace_all(
            tuple(replacements),
            command.expected_version,
            guard,
            preserve_anchor_version=True,
            actor_id=actor_id,
        )

    async def initialize_owner(
        self, actor_id: UUID, record: RecordResult
    ) -> RecordResult:
        "Initialize owner internally, preserving version one; not an HTTP option."
        graph = await self._repository.graph()
        field = graph.definition(record.object_key).owner_field
        if field is None:
            return record
        relation = graph.endpoint(record.object_key, field)
        anchor = RecordReference(record.object_key, record.id)
        endpoint = RelationEndpoint(relation, anchor)
        target = RecordReference("User", actor_id)

        async def guard(plan: RelationPlan) -> None:
            if plan.anchor.version != 1 or plan.removed or plan.added != (target,):
                fail_value(
                    "Owner initialization is restricted to the initial create command"
                )

        result = await self._writer.execute(
            RelationMutation(
                endpoint, 1, "set", target, initial=True, actor_id=actor_id
            ),
            guard,
        )
        return result.anchor

    async def initialize_workflow_context(
        self, task_id: UUID, source: RecordReference
    ) -> None:
        """Project a single workflow source while creating its human task."""
        graph = await self._repository.graph()
        contexts = graph.get("Task", "contexts")
        if source.object_key == "Task":
            owners = await self._repository.current(RelationEndpoint(contexts, source))
            if len(owners) != 1:
                return
            source = owners[0]
        if not any(
            item.key == source.object_key and task_context_enabled(item)
            for item in contexts.targets
        ):
            return
        endpoint = RelationEndpoint(contexts, RecordReference("Task", task_id))

        async def guard(plan: RelationPlan) -> None:
            if (
                plan.anchor.version != 1
                or plan.anchor.values.get("workflowStatus") not in {"approval", "form"}
                or plan.removed
                or plan.added != (source,)
            ):
                fail_value("Workflow context must be initialized on a new waiting task")

        await self._writer.execute(
            RelationMutation(endpoint, 1, "link", source, initial=True), guard
        )
