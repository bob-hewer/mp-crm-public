"""ACL-safe metadata projection for record forms, relations and pickers."""

import hashlib
import json
from copy import deepcopy
from dataclasses import replace
from typing import TYPE_CHECKING, Literal, cast
from uuid import UUID

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.access.relation_metadata import (
    endpoint_metadata,
    relation_value_schema,
)
from mp_crm.core.access.unique_candidates import visible_unique_sets
from mp_crm.core.auth.external_projection import external_read
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.profiling import measured_sync
from mp_crm.fields.catalogue import RELATION_TYPES, capabilities
from mp_crm.fields.json_schema import field_schema
from mp_crm.options.metadata import option_metadata
from mp_crm.presentation.entity_ui import entity_ui
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.presentation.ui_projection import public_ui
from mp_crm.records.crm_task_root import schedule_field_label_keys
from mp_crm.records.field_catalogue import (
    AUTHOR_FILTER_OPERATORS,
    AUTHOR_KEYS,
    readable_fields,
)
from mp_crm.records.field_rules import presentation_rules, rule_dependencies
from mp_crm.records.filters import (
    TASK_RESOURCE_OPERATORS,
    TASK_RESOURCE_TARGETS,
    FieldRuleScope,
    iter_filters,
    parse_filters,
)
from mp_crm.records.models import FieldDefinition

if TYPE_CHECKING:
    from mp_crm.core.access.models import RecordAction


class AuthorizedMetadata:
    def __init__(
        self,
        uow: IUnitOfWork,
        authorization: RecordAuthorization,
        repository: IAccessRepository,
        layouts: LayoutQueries,
    ) -> None:
        self._uow = uow
        self._authorization = authorization
        self._repository = repository
        self._layouts = layouts

    async def get(
        self,
        actor_id: UUID,
        key: str,
        *,
        projection: Literal["full", "field_keys"] = "full",
        include_detail_layout: bool = False,
    ) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(actor_id, key, reference=True)
            if projection == "field_keys":
                decision.require("read")
                label_keys = schedule_field_label_keys(
                    json.loads(decision.definition.snapshot)
                )
                return {
                    "key": decision.definition.key,
                    "fields": [
                        {"key": field.key}
                        | (
                            {"labelKey": label_keys[field.key]}
                            if field.key in label_keys
                            else {}
                        )
                        for field in readable_fields(decision.definition)
                        if decision.field_readable(field.key)
                    ],
                }
            result = self.project(decision)
            if include_detail_layout:
                result["detailLayout"] = await self._layouts.for_decision(
                    decision, "detail"
                )
            return result

        return await self._uow.execute(operation, read=True)

    async def self_profile(self, actor_id: UUID) -> dict[str, object]:
        async def operation() -> dict[str, object]:
            decision = await self._authorization.resolve(
                actor_id,
                "User",
                reference=True,
                self_profile=True,
            )
            return self.project(decision)

        return await self._uow.execute(operation, read=True)

    @classmethod
    @measured_sync("metadataProjection")
    def project(cls, decision: RecordDecision) -> dict[str, object]:
        key = decision.definition.key
        decision.require("read")
        grouped_fields: frozenset[str] = (
            entity_ui(decision.definition).schedule_fields
            if decision.definition.persistence == "physical"
            and not decision.definition.service_managed
            else frozenset()
        )
        label_keys = schedule_field_label_keys(json.loads(decision.definition.snapshot))
        retype_blocked: set[str] = (
            {
                field_key
                for object_plan in decision.access_plan.objects.values()
                for field in object_plan.field_definitions.values()
                for owner, field_key in field.dependencies
                if decision.administrator and owner == key and not field.archived
            }
            if decision.administrator and decision.access_plan is not None
            else set()
        )
        fields = [
            cls._descriptor(decision, field, schedule_part=field.key in grouped_fields)
            | ({"labelKey": label_keys[field.key]} if field.key in label_keys else {})
            | (
                {
                    "expressionRetypeAllowed": (
                        field.key not in retype_blocked
                        and field.key
                        not in {
                            decision.definition.title_field,
                            decision.definition.owner_field,
                            decision.definition.group_field,
                        }
                        and decision.definition.persistence == "physical"
                    )
                }
                if decision.administrator and field.type == "expression"
                else {}
            )
            for field in readable_fields(decision.definition)
            if decision.field_readable(field.key)
        ]
        relations: list[dict[str, object]] = []
        if decision.graph is not None:
            for relation in decision.graph.all():
                endpoints: list[tuple[str, str]] = []
                if relation.source.key == key:
                    endpoints.append((relation.spec.source_field, "forward"))
                inverse = relation.spec.inverse_field(key)
                if inverse is not None:
                    endpoints.append((inverse, "reverse"))
                for endpoint, direction in endpoints:
                    if decision.field_readable(endpoint):
                        relations.append(
                            {
                                "sourceObject": relation.source.key,
                                "key": relation.spec.key,
                                "field": endpoint,
                                "kind": relation.spec.kind,
                                "direction": direction,
                                **endpoint_metadata(
                                    decision,
                                    relation,
                                    reverse=direction == "reverse",
                                ),
                            }
                        )
        owner = decision.definition.owner_field
        owner = owner if owner and decision.field_readable(owner) else None
        title = decision.definition.title_field
        ui = public_ui(decision)
        actions: tuple[RecordAction, ...] = (
            "read",
            "create",
            "update",
            "delete",
            "restore",
            "relate",
            "assign",
            "read_feed",
            "comment",
            "attach",
        )
        unique_sets = visible_unique_sets(decision)
        return {
            "uniqueFieldSets": unique_sets,
            "actions": {
                action: decision.allows(action)
                and (decision.definition.persistence == "physical" or action == "read")
                for action in actions
            },
            "key": key,
            "objectId": str(decision.definition.id),
            "feedEnabled": decision.definition.feed_enabled,
            "persistence": decision.definition.persistence,
            "ownerField": owner,
            "titleField": title if decision.field_readable(title) else None,
            "fields": fields,
            "relations": relations,
            "ui": ui,
            "policyRevision": decision.policy.revision,
            "modelRevision": decision.model_revision,
            "schemaRevision": cls._projection_revision(
                {
                    "fields": fields,
                    "relations": relations,
                    "title": title if decision.field_readable(title) else None,
                    "ui": ui,
                    "owner": owner,
                    "uniqueFieldSets": unique_sets,
                }
            ),
            "valuesSchemas": cls._values_schemas(decision),
        }

    @staticmethod
    def _projection_revision(projection: dict[str, object]) -> str:
        # Never publish a raw source hash containing hidden defaults/options:
        # it would make low-entropy hidden settings guessable by comparison.
        body = json.dumps(
            projection,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        )
        return hashlib.sha256(body.encode("utf-8")).hexdigest()

    @classmethod
    def _descriptor(
        cls,
        decision: RecordDecision,
        field: FieldDefinition,
        *,
        schedule_part: bool = False,
    ) -> dict[str, object]:
        writable = cls._writable(decision, field)
        queryable = decision.query_field_readable(field.key)
        filterable = queryable and field.query_filter
        sortable = (
            queryable
            and field.query_sort
            and capabilities(field.value_type)["sortable"] is True
        )
        result: dict[str, object] = {
            "key": field.key,
            "type": field.type,
            "showInFeed": field.show_in_feed,
            "required": field.required,
            "editability": field.effective_editability,
            "configuredEditability": field.editability,
            "clockDependent": field.clock_dependent,
            "computed": field.computed,
            "previewInputs": cls._preview_inputs(decision, field),
            "storage": field.storage,
            "resultType": field.value_type,
            "writable": writable,
            "uiEditable": writable and field.editability in {"editable", "read_only"},
            "hidden": field.hidden,
            **({"schedulePart": True} if schedule_part else {}),
            **(
                {"workflowService": {"publishExternal": field.service_external}}
                if field.service_external is not None
                else {}
            ),
            "copyable": field.copyable,
            "inlineEditable": field.inline_editable,
            "api": {"read": field.api_read, "write": field.api_write},
            "query": {
                "filter": filterable,
                "sort": sortable,
                "search": queryable and field.query_search,
            },
            "presentation": {
                "create": field.presentation_create,
                "detail": field.presentation_detail,
                "compact": field.presentation_compact,
                "list": field.presentation_list,
                "layoutEditor": field.presentation_layout_editor,
            },
            "config": deepcopy(
                field.result_config
                if field.type in {"lookup", "rollup"}
                else field.config
                | (field.result_config if field.type == "expression" else {})
            ),
            **capabilities(field.value_type),
        }
        if not filterable:
            result["filterOperators"] = []
        elif field.storage == "envelope" and field.key in AUTHOR_KEYS:
            result["filterOperators"] = list(AUTHOR_FILTER_OPERATORS)
        elif decision.definition.key == "Task" and field.key in TASK_RESOURCE_TARGETS:
            result["filterOperators"] = [
                *cast("list[str]", result["filterOperators"]),
                *TASK_RESOURCE_OPERATORS,
            ]
        result["sortable"] = sortable
        result["searchable"] = queryable and field.query_search
        result["storage"] = field.storage
        result.update(option_metadata(decision, field))
        if field.type not in RELATION_TYPES:
            result["valueSchema"] = field_schema(field)
        rules: dict[str, object] = {}
        unavailable: list[str] = []
        for key, filters in presentation_rules(field):
            if all(
                decision.field_readable(dependency)
                for item in iter_filters(
                    parse_filters(
                        filters, decision.definition, rule_scope=FieldRuleScope()
                    )
                )
                for dependency in rule_dependencies(item)
            ):
                rules[key] = deepcopy(filters)
            else:
                unavailable.append(key)
        if rules:
            result["rules"] = rules
        if unavailable:
            result["rulesUnavailable"] = unavailable
            if "editable" in unavailable:
                result["uiEditable"] = False
        return result

    @staticmethod
    def _preview_inputs(
        decision: RecordDecision, field: FieldDefinition
    ) -> list[str] | None:
        """Project the calculation owner's transitive local inputs without ACL leaks."""
        inputs = {
            key
            for object_key, key in field.dependencies
            if object_key == decision.definition.key
        }
        if field.clock_dependent or any(
            not decision.field_readable(key) for key in inputs
        ):
            return None
        return sorted(inputs)

    @classmethod
    def _values_schemas(cls, decision: RecordDecision) -> dict[str, object]:
        schemas: dict[str, object] = {}
        for mode in ("read", "create", "patch"):
            properties: dict[str, object] = {}
            required: list[str] = []
            for field in decision.definition.fields:
                if not decision.field_readable(field.key):
                    continue
                action = "create" if mode == "create" else "update"
                if field.type in RELATION_TYPES:
                    if mode == "read" or not cls._writable(decision, field, action):
                        continue
                    properties[field.key] = relation_value_schema(
                        decision, field, update=mode == "patch"
                    )
                    if mode == "create" and field.always_required:
                        required.append(field.key)
                    continue
                if mode != "read" and (
                    decision.definition.persistence != "physical"
                    or not field.potentially_editable
                    or not decision.field_writable(field.key, action)
                ):
                    continue
                properties[field.key] = field_schema(
                    replace(field, required=False) if mode == "read" else field
                )
                if (mode == "read" and not field.computed) or (
                    mode == "create"
                    and field.required
                    and "required" not in field.rules
                    and not field.has_default
                ):
                    required.append(field.key)
            if mode == "read" and external_read():
                group_service_schema(decision, properties, required)
            schemas[mode] = {
                "type": "object",
                "properties": properties,
                "required": required,
                "additionalProperties": False,
            }
        return schemas

    @staticmethod
    def _writable(
        decision: RecordDecision,
        field: FieldDefinition,
        action: RecordAction = "update",
    ) -> bool:
        if (
            decision.definition.persistence != "physical"
            or not field.potentially_editable
            or field.archived
        ):
            return False
        if not decision.field_writable(field.key, action):
            return False
        if field.type not in {"relation", "relation_many"}:
            return True
        if decision.graph is None:
            return False
        relation = decision.graph.endpoint(decision.definition.key, field.key)
        ownership = relation.spec.source_field in {
            relation.source.owner_field,
            relation.source.group_field,
        }
        if ownership:
            return (
                relation.source.key == decision.definition.key
                and relation.spec.source_field == field.key
                and decision.allows("assign")
            )
        return decision.allows("relate")


def group_service_schema(
    decision: RecordDecision, properties: dict[str, object], required: list[str]
) -> None:
    service = {
        field.key: properties.pop(field.key)
        for field in decision.definition.fields
        if field.service_external and field.key in properties
    }
    if service:
        required[:] = [key for key in required if key not in service]
        properties["_service"] = {
            "type": "object",
            "properties": service,
            "additionalProperties": False,
        }
