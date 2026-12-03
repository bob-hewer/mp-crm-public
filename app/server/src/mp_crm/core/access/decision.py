"""Pure default-deny object/field evaluation, shared by all public record operations."""

from __future__ import annotations

from dataclasses import dataclass, replace
from dataclasses import field as dataclass_field
from typing import TYPE_CHECKING

from mp_crm.core.access.access_plan import compile_access_plan
from mp_crm.core.access.administration import permits
from mp_crm.core.access.dynamic_value_scope import (
    condition_scopes,
    validate_dynamic_source,
)
from mp_crm.core.access.effective_acl import merge_effective_acl
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.private_ownership import private_ownership
from mp_crm.core.access.related_predicate import (
    prepare_predicates,
    related_predicate_scope,
)
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.core.auth.external_projection import external_read
from mp_crm.records.field_catalogue import (
    ENVELOPE_KEYS,
    readable_field,
    readable_fields,
)
from mp_crm.records.filters import (
    TASK_RESOURCE_OPERATORS,
    DynamicFilter,
    RelationFilter,
    iter_filters,
    normalize_search,
    parse_filters,
    query_fields,
)
from mp_crm.records.projection import RecordProjection
from mp_crm.records.query import RecordQueryPlan, validate_sort
from mp_crm.records.resource_booking import RESOURCE_GRANT_LISTS, TARGETS
from mp_crm.records.selection import (
    RecordSelection,
    ReservationVisibility,
    RowVisibility,
)
from mp_crm.records.task_context import TASK_OBJECTS

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.access.access_plan import EffectiveAccessPlan, ObjectAccessPlan
    from mp_crm.relations.graph import RelationGraph

if TYPE_CHECKING:
    from mp_crm.core.access.models import PolicyState, RecordAction
    from mp_crm.records.filters import FilterNode
    from mp_crm.records.models import FieldDefinition, ObjectDefinition, RecordResult
    from mp_crm.records.selection import PrivateOwnership


@dataclass(frozen=True, slots=True)
class RecordDecision:
    definition: ObjectDefinition
    policy: PolicyState
    administrator: bool = False
    actor_id: UUID | None = None
    groups: tuple[UUID, ...] = ()
    graph: RelationGraph | None = None
    model_revision: str = ""
    access_plan: EffectiveAccessPlan | None = dataclass_field(
        default=None, repr=False, compare=False
    )
    _object_plan: ObjectAccessPlan = dataclass_field(
        init=False, repr=False, compare=False
    )

    def __post_init__(self) -> None:
        access = self.access_plan
        current = (
            access.objects.get(self.definition.key) if access is not None else None
        )
        if (
            access is None
            or access.acl.source_policy is not self.policy
            or access.acl.administrator != self.administrator
            or access.actor_id != self.actor_id
            or access.groups != self.groups
            or access.graph is not self.graph
            or current is None
            or current.definition is not self.definition
        ):
            # Direct pure decisions retain their accepted constructor. Production
            # resolve supplies the shared plan for the complete applied domain.
            definitions = (self.definition,)
            canonical = merge_effective_acl(
                self.policy, definitions, administrator=self.administrator
            )
            access = compile_access_plan(
                canonical,
                definitions,
                graph=self.graph,
                actor_id=self.actor_id,
                groups=self.groups,
            )
            object.__setattr__(self, "access_plan", access)
        object.__setattr__(self, "_object_plan", access.objects[self.definition.key])

    def _field_definition(self, key: str) -> FieldDefinition:
        value = self._object_plan.field_definitions.get(key)
        return value if value is not None else readable_field(self.definition, key)

    def read_projection(self, *, reference_label: bool = False) -> RecordProjection:
        ids = self._object_plan.read.allowed_ids() & {
            field.id for field in self.definition.fields
        }
        if reference_label:
            ids = ids | {self._field_definition(self.definition.title_field).id}
        return RecordProjection(self.definition.id, ids)

    def scope(self, action: RecordAction) -> str:
        return self._object_plan.scopes[action]

    def allows(self, action: RecordAction) -> bool:
        return self.scope(action) != "denied"

    def can_reference_module(self, key: str) -> bool:
        if self.administrator or key in {"User", "Group", "Role"}:
            return True
        return permits(self.policy, "tasks" if key in TASK_OBJECTS else "crm", "read")

    def visibility(self, action: RecordAction) -> RowVisibility:
        return replace(
            self._object_plan.row_visibility[action],
            privacy=self._privacy(),
            reservation=self._reservation(),
        )

    def selection(self, *actions: RecordAction) -> RecordSelection:
        return RecordSelection(
            visibility=tuple(
                self._object_plan.row_visibility[action] for action in actions
            ),
            privacy=self._privacy(),
            reservation=self._reservation(),
        )

    def _reservation(self) -> ReservationVisibility | None:
        key = self.definition.key
        if key not in {"Occupancy", "Booking"} or self.graph is None:
            return None
        task = replace(self, definition=self.graph.definition("Task"))
        return ReservationVisibility(
            self.graph.get(key, "task"),
            task.visibility("read"),
            self.graph.get("Occupancy", "booking") if key == "Occupancy" else None,
            self.graph.get("Booking", "task") if key == "Occupancy" else None,
        )

    def _privacy(self) -> PrivateOwnership | None:
        rule = private_ownership(self.definition, self.graph, self.actor_id)
        if (
            rule
            and self.definition.key == "Task"
            and self.graph
            and not self.administrator
        ):
            contexts = self.graph.get("Task", "contexts")
            targets: list[tuple[UUID, RowVisibility]] = []
            if permits(self.policy, "crm", "read"):
                for target in contexts.targets:
                    if target.archived or target.key == "Task":
                        continue
                    related = replace(self, definition=target)
                    if related.allows("read"):
                        targets.append((target.id, related.visibility("read")))
            return replace(
                rule,
                crm_contexts=contexts,
                parent=self.graph.get("Task", "parent"),
                context_visibility=tuple(targets),
            )
        return rule

    def require(self, action: RecordAction) -> None:
        if not self.allows(action):
            raise AccessDeniedError

    def field_allowed(self, field: str, action: str) -> bool:
        field_id = self._field_definition(field).id
        access = self.access_plan
        if access is None:
            raise AssertionError
        canonical = access.acl.objects[self.definition.key]
        if action == "read":
            return field_id in canonical.read_fields
        if action == "update":
            return field_id in canonical.edit_fields
        if action == "create":
            return field_id in canonical.initial_value_fields
        return False

    def plain_field_readable(self, field: str) -> bool:
        return self._object_plan.read.allows(self._field_definition(field).id)

    def searchable_fields(self) -> tuple[str, ...]:
        return tuple(
            field.key
            for field in readable_fields(self.definition)
            if field.query_search
            and not field.archived
            and self.query_field_readable(field.key)
        )

    def field_readable(self, field: str) -> bool:
        # A published computed result has its own ACL, independent of its inputs.
        return self.plain_field_readable(field) and (
            not external_read()
            or self._field_definition(field).service_external is not False
        )

    def query_field_readable(self, field: str) -> bool:
        value = self._field_definition(field)
        if value.virtual or not self.field_readable(field):
            return False
        if value.type in {"relation", "relation_many"}:
            try:
                relation_filter_scope(self, field)
            except AccessDeniedError:
                return False
        return True

    def field_writable(
        self, field: str, action: RecordAction, *, via_inverse: bool = False
    ) -> bool:
        if action == "create":
            plan = self._object_plan.initial_values
        elif action == "update":
            plan = (
                self._object_plan.inverse_edit
                if via_inverse
                else self._object_plan.edit
            )
        else:
            return False
        if not plan.allows(self._field_definition(field).id):
            return False
        # A blanket resource grant also requires write access to its membership list.
        related = (
            RESOURCE_GRANT_LISTS.get(field) if self.definition.key in TARGETS else None
        )
        return related is None or plan.allows(self._field_definition(related).id)

    def validate_query(
        self,
        filters: tuple[FilterNode, ...],
        sort_field: str | None,
    ) -> None:
        self.require("read")
        conditions = tuple(iter_filters(filters))
        for item in conditions:
            if isinstance(item, DynamicFilter):
                validate_dynamic_source(self, item)
            if isinstance(item, RelationFilter):
                scope = relation_filter_scope(self, item.field)
                if item.reference is not None or item.references:
                    targets = (
                        (scope.relation.source,)
                        if scope.reverse
                        else scope.relation.targets
                    )
                    allowed = {
                        target.key
                        for target in targets
                        if any(target.id == object_id for object_id, _ in scope.targets)
                    }
                    if any(
                        reference.object_key not in allowed
                        for reference in (
                            *item.references,
                            *((item.reference,) if item.reference else ()),
                        )
                    ):
                        raise AccessDeniedError
        names = [name for name in query_fields(conditions) if "." not in name]
        if any(not self._field_definition(key).query_filter for key in names):
            raise AccessDeniedError
        if sort_field is not None:
            if not self._field_definition(sort_field).query_sort:
                raise AccessDeniedError
            names.append(sort_field)
        if any(not self.query_field_readable(name) for name in names):
            # Hidden fields cannot be probed through equality, sort, NULL or count.
            raise AccessDeniedError

    def parse_query(
        self, filters: object | None, sort_field: str | None = None
    ) -> tuple[FilterNode, ...]:
        """Reject unknown and hidden field probes before typed value parsing."""
        known = {field.key for field in readable_fields(self.definition)}

        normalized, definition = prepare_predicates(self, filters, known)
        if sort_field is not None and (
            sort_field not in known or not self.query_field_readable(sort_field)
        ):
            raise AccessDeniedError
        parsed = parse_filters(
            normalized, definition, allow_paths=definition is not self.definition
        )
        self.validate_query(parsed, sort_field)
        return parsed

    def query_plan(
        self,
        filters: object | None = None,
        *,
        sort_field: str | None = None,
        sort_direction: str = "asc",
        search: str | None = None,
    ) -> RecordQueryPlan:
        parsed = self.parse_query(filters, sort_field)
        direction = validate_sort(self.definition, sort_field, sort_direction)
        return RecordQueryPlan(
            self.definition,
            self.query_selection(parsed),
            parsed,
            normalize_search(search),
            self.searchable_fields(),
            sort_field,
            direction,
        )

    def query_selection(self, filters: tuple[FilterNode, ...]) -> RecordSelection:
        effective = {
            item.field
            for item in iter_filters(filters)
            if item.operator in TASK_RESOURCE_OPERATORS
        }
        return replace(
            self.selection("read"),
            actor_id=self.actor_id,
            dynamic_values=tuple(
                related_predicate_scope(self, item.field)
                for item in iter_filters(filters)
                if "." in item.field
            )
            + tuple(
                scope
                for item in iter_filters(filters)
                if isinstance(item, DynamicFilter)
                for scope in condition_scopes(self, item)
            ),
            relation_filters=tuple(
                relation_filter_scope(
                    self, field, effective_resource=field in effective
                )
                for field in sorted(
                    {
                        item.field
                        for item in iter_filters(filters)
                        if isinstance(item, RelationFilter)
                        or (
                            isinstance(item, DynamicFilter)
                            and "." not in item.field
                            and self._field_definition(item.field).type
                            in {"relation", "relation_many"}
                        )
                    }
                )
            ),
        )

    def validate_values(self, values: dict[str, object], action: RecordAction) -> None:
        self.require(action)
        self.require("read")
        for key in values:
            if not self.field_writable(key, action):
                raise AccessDeniedError

    def public_record(self, record: RecordResult) -> RecordResult:
        self.require("read")
        values = self._object_plan.project_values(record.values)
        published: tuple[str, ...] = ()
        if external_read():
            for field in self.definition.fields:
                if field.service_external is False:
                    values.pop(field.key, None)
            published = tuple(
                field.key
                for field in self.definition.fields
                if field.service_external and field.key in values
            )
        return replace(
            record,
            values=values,
            external_service_fields=published,
            hidden_envelope_fields=tuple(
                key for key in ENVELOPE_KEYS if not self.field_readable(key)
            ),
        )
