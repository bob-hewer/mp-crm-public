"""Metadata-aware mapping checks before a graph becomes an immutable version."""

from collections.abc import Awaitable, Callable
from dataclasses import replace
from uuid import UUID

from pydantic import JsonValue, ValidationError

from mp_crm.calculations.errors import CalculationError
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.record_preview import AuthorizedRecordPreview
from mp_crm.core.config import Settings
from mp_crm.core.identity.errors import IdentityAccessDeniedError
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.call_contracts import input_fields, input_types
from mp_crm.core.workflows.condition_binding import bind_condition
from mp_crm.core.workflows.definition import Definition, Graph, Node, references
from mp_crm.core.workflows.dry_run import capture, rehearse_node
from mp_crm.core.workflows.expressions import (
    expression_compatible,
    literal_type,
    mapping_kind,
    mapping_type,
    reference_type,
    symbolic,
)
from mp_crm.core.workflows.form_templates import prepare_form
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.human_models import HumanField
from mp_crm.core.workflows.reference_types import field_type, human_type
from mp_crm.core.workflows.related_paths import bind_related, related_paths
from mp_crm.core.workflows.task_moves import WorkflowBoardMove, WorkflowTaskMoves
from mp_crm.core.workflows.validation_errors import (
    WorkflowValidationError,
    node_error,
)
from mp_crm.core.workflows.value_bindings import compile_binding, mappings, node_targets
from mp_crm.core.workflows.value_types import ValueType, compatible
from mp_crm.records.codec import decode
from mp_crm.records.errors import LocalizedValidationError, RecordError, fail_value
from mp_crm.records.field_catalogue import (
    readable_fields,
    workflow_field_path,
)
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value

__all__ = [
    "ValueType",
    "WorkflowValueValidation",
    "check_reference",
    "compatible",
    "field_type",
    "node_outputs",
    "object_keys",
    "operation_objects",
    "trigger_inputs",
    "validate_graph",
    "validate_node",
]


def check_reference(
    value: JsonValue, target: ValueType, sources: dict[str, ValueType]
) -> bool:
    if mapping_kind(value) in {"$expr", "$template"}:
        try:
            source = mapping_type(value, sources)
            if not expression_compatible(source, target):
                fail_value(f"Incompatible workflow expression → {target.kind}")
        except CalculationError as error:
            fail_value(str(error))
        return True
    if not isinstance(value, dict) or set(value) != {"$ref"}:
        return False
    path = str(value["$ref"])
    source = reference_type(path, sources)
    # Unstructured API inputs use the shared value codec during execution.
    # They are never offered as typed choices in the visual editor.
    if source is None and (path.startswith(("input.", "item.")) or path == "item"):
        validate_record_reference(path, sources)
        return True
    if source is None or not compatible(source, target):
        fail_value(f"Incompatible workflow value: {path} → {target.kind}")
    return True


def validate_record_reference(
    path: str,
    sources: dict[str, ValueType],
    decisions: dict[str, RecordDecision] | None = None,
) -> None:
    # An action collection without a singular record cannot supply these aliases.
    # Keep them out of the legacy unstructured-input fallback as well.
    if (
        "input.records" in sources
        and "input.record.id" not in sources
        and any(
            path == root or path.startswith(f"{root}.")
            for root in ("input.record", "input.recordId", "trigger")
        )
    ):
        fail_value(f"Unavailable workflow record reference for this action: {path}")
    if (
        path.split(".", 1)[0] in {"parent", "currentRecord"}
        and reference_type(path, sources) is None
    ):
        fail_value(f"Unavailable loop reference: {path}")
    record_path = path.partition(".values.")[0]
    for root in {record_path, "input.record", "item"}:
        if (
            f"{root}.id" in sources
            and path.startswith(f"{root}.values.")
            and path not in sources
        ):
            fail_value(f"Unknown workflow record field reference: {path}")
    if decisions is None:
        return
    match path.split(".", 3):
        case ["steps", node, "values", field_path]:
            owner = sources.get(f"steps.{node}.id")
            if owner and len(owner.objects) == 1 and owner.objects[0] in decisions:
                field = decisions[owner.objects[0]].definition.field(
                    field_path.split(".", 1)[0]
                )
                if field.archived or ("." in field_path and path not in sources):
                    fail_value(f"Unknown workflow record field reference: {path}")
        case _:
            return


class WorkflowValueValidation:
    def __init__(
        self,
        authorization: RecordAuthorization,
        settings: Settings,
        preview: AuthorizedRecordPreview,
        human: WorkflowHumanTasks,
        moves: WorkflowTaskMoves,
    ) -> None:
        self._authorization = authorization
        self._settings = settings
        self._preview = preview
        self._human = human
        self._moves = moves

    async def validate(
        self,
        actor_id: UUID,
        definition: Definition,
        *,
        published: bool = False,
        bindings: dict[str, JsonValue] | None = None,
    ) -> dict[str, str]:
        decisions: dict[str, RecordDecision] = {}

        async def decision(key: str) -> RecordDecision:
            if key not in decisions:
                decisions[key] = await self._authorization.resolve(
                    actor_id, key, reference=True
                )
            return decisions[key]

        unavailable: dict[str, str] = {}
        for key in sorted(object_keys(definition.graph)):
            try:
                await decision(key)
            except RecordError as error:
                unavailable[key] = str(error)
            except AccessDeniedError:
                unavailable[key] = "Object is unavailable to the execution account"
        inputs = await definition_inputs(definition, decision)
        await _load_related_decisions(definition.graph, decisions, decision)
        errors: list[str] = []
        messages: list[LocalizedValidationError] = []
        condition_bindings = validate_graph(
            definition.graph,
            decisions,
            inputs,
            errors,
            unavailable,
            lambda node, selected: rehearse_node(
                node, selected, self._settings, messages
            ),
            value_bindings=bindings,
        )
        await self._preview_nodes(
            actor_id, definition.graph, decisions, errors, published=published
        )
        if errors:
            raise WorkflowValidationError(tuple(dict.fromkeys(errors)), tuple(messages))
        return condition_bindings

    async def _validate_move(self, actor: UUID, node: Node, errors: list[str]) -> None:
        transition = node.config.get("taskTransition")
        if transition is not None:
            if node.kind != "update" or node.config.get("objectKey") != "Task":
                errors.append(
                    node_error(
                        node, "Переход доски доступен только для изменения задачи"
                    )
                )
            elif not symbolic(transition):
                try:
                    await self._moves.validate(
                        actor, WorkflowBoardMove.model_validate(transition)
                    )
                except (ValueError, RecordError, AccessDeniedError) as error:
                    errors.append(node_error(node, str(error)))

    async def _preview_nodes(
        self,
        actor: UUID,
        graph: Graph,
        decisions: dict[str, RecordDecision],
        errors: list[str],
        *,
        published: bool,
    ) -> None:
        for node in graph.nodes:
            key = node.config.get("objectKey")
            values = node.config.get("values", {})
            valid = not any(
                message.startswith(node_error(node, "")) for message in errors
            )
            if not published:
                await self._validate_move(actor, node, errors)
            if (
                node.kind in {"form", "approval"}
                and valid
                and not symbolic(node.config.get("assigneeId"))
            ):
                try:
                    await self._human.validate_spec(prepare_form(node).spec, actor)
                except IdentityAccessDeniedError:
                    errors.append(
                        node_error(node, "Human task requires an active assignee")
                    )
            if (
                node.kind == "create"
                and isinstance(key, str)
                and key in decisions
                and isinstance(values, dict)
                and not symbolic(values)
                and valid
            ):
                try:
                    await self._preview.execute(
                        actor, key, decisions[key].model_revision, dict(values)
                    )
                except RecordError as error:
                    errors.append(node_error(node, str(error)))
                except AccessDeniedError:
                    errors.append(
                        node_error(
                            node,
                            "The execution account cannot preview these record values",
                        )
                    )
            if node.body:
                await self._preview_nodes(
                    actor, node.body, decisions, errors, published=published
                )


async def _load_related_decisions(
    graph: Graph,
    decisions: dict[str, RecordDecision],
    decision: Callable[[str], Awaitable[RecordDecision]],
) -> None:
    paths = related_paths(graph)
    keys = {path.rsplit(".", 2)[-2] for path in paths}
    for source in tuple(decisions.values()):
        for field in readable_fields(source.definition):
            if (
                field.key in keys
                and field.type in {"relation", "relation_many"}
                and source.field_readable(field.key)
            ):
                relation = field_type(source, field.key)
                if len(relation.objects) == 1 and not relation.polymorphic:
                    try:
                        await decision(relation.objects[0])
                    except (RecordError, AccessDeniedError):
                        continue


async def definition_inputs(
    definition: Definition, decision: Callable[[str], Awaitable[RecordDecision]]
) -> dict[str, ValueType]:
    if definition.trigger.object_key:
        return trigger_inputs(definition, await decision(definition.trigger.object_key))
    inputs = input_types(definition.trigger)
    if definition.trigger.kind == "subworkflow":
        for field in input_fields(definition.trigger):
            if field.kind == "record" and field.object_key:
                inputs.update(
                    _record_sources(
                        f"input.{field.name}", await decision(field.object_key)
                    )
                )
    return inputs


def validate_graph(  # noqa: PLR0913 - one traversal with caller-owned rehearsal and diagnostics.
    graph: Graph,
    decisions: dict[str, RecordDecision],
    inputs: dict[str, ValueType],
    errors: list[str],
    unavailable: dict[str, str],
    rehearse: Callable[[Node, dict[str, RecordDecision]], tuple[str, ...]],
    *,
    value_bindings: dict[str, JsonValue] | None = None,
    graph_path: tuple[str, ...] = (),
) -> dict[str, str]:
    bindings: dict[str, str] = {}
    sources = dict(inputs)
    sources["index"] = ValueType("integer")
    for node in graph.nodes:
        capture(
            [], lambda current=node: sources.update(node_outputs(current, decisions))
        )
    bind_related(related_paths(graph), sources, decisions)
    for node in graph.nodes:
        local = [] if node.kind == "condition" else list(rehearse(node, decisions))
        if node.kind == "condition":

            def bind(current: Node = node) -> None:
                bindings[current.id] = bind_condition(current.config, sources)

            capture(local, bind)
        key = node.config.get("objectKey")
        if isinstance(key, str) and key in unavailable:
            local.append(unavailable[key])
        capture(local, lambda current=node: validate_node(current, decisions, sources))
        if value_bindings is not None:

            def bind_values(current: Node = node) -> None:
                if not any(
                    mapping_kind(value) != "$ref"
                    for _, value in mappings(current.config)
                ):
                    return
                key = current.config.get("objectKey")
                decision = decisions.get(key) if isinstance(key, str) else None
                targets = node_targets(
                    current,
                    (lambda name: field_type(decision, name)) if decision else None,
                )
                value_bindings["/".join((*graph_path, current.id))] = compile_binding(
                    current.config, sources, targets
                )

            capture(local, bind_values)
        errors.extend(node_error(node, message) for message in dict.fromkeys(local))
        if node.body:
            nested = _body_inputs(node, inputs, sources, decisions, errors)
            bind_loop_record(
                node.body,
                "/".join((*graph_path, node.id)),
                nested.get("currentRecord.id"),
                value_bindings,
            )
            bindings.update(
                {
                    f"{node.id}/{key}": value
                    for key, value in validate_graph(
                        node.body,
                        decisions,
                        nested,
                        errors,
                        unavailable,
                        rehearse,
                        value_bindings=value_bindings,
                        graph_path=(*graph_path, node.id),
                    ).items()
                }
            )
    return bindings


def _loop_source_type(
    items: JsonValue, sources: dict[str, ValueType]
) -> ValueType | None:
    if mapping_kind(items) == "$ref" and isinstance(items, dict):
        path = str(items["$ref"])
        root = path.partition(".")[0]
        if root in {"input", "item"} and not any(
            key == root or key.startswith(root + ".") for key in sources
        ):
            # Legacy action inputs and their loop items have no declared shape.
            # validate_node checks record references before inferring the loop body.
            return None
    return mapping_type(items, sources)


def bind_loop_record(
    body: Graph,
    path: str,
    record: ValueType | None,
    bindings: dict[str, JsonValue] | None,
) -> None:
    if bindings is None or not record or not record.objects:
        return
    fields = loop_record_fields(body)
    if fields is not None and not fields:
        return
    binding = bindings.get(path)
    field_names: list[JsonValue] = []
    if fields is not None:
        field_names.extend(sorted(fields))
    value: dict[str, JsonValue] = {
        **(binding if isinstance(binding, dict) else {}),
        "loopObject": record.objects[0],
        "loopFields": field_names if fields is not None else None,
    }
    bindings[path] = value


def loop_record_fields(graph: Graph, root: str = "currentRecord") -> set[str] | None:
    fields: set[str] = set()
    for node in graph.nodes:
        for path in references(node.config):
            if path in {root, root + ".values"}:
                return None
            if path.startswith(root + "."):
                fields.add(
                    path.removeprefix(root + ".").removeprefix("values.").split(".")[0]
                )
        if node.body:
            nested = loop_record_fields(node.body, "parent." + root)
            if nested is None:
                return None
            fields.update(nested)
    return fields


def _body_inputs(
    node: Node,
    inputs: dict[str, ValueType],
    sources: dict[str, ValueType],
    decisions: dict[str, RecordDecision],
    errors: list[str],
) -> dict[str, ValueType]:
    nested = {
        (
            "parent." + key
            if key.split(".")[0] in {"item", "index", "currentRecord", "parent"}
            else key
        ): value
        for key, value in inputs.items()
    }
    items = node.config.get("items")
    item_type: ValueType | None = None
    if isinstance(items, list):
        try:
            item_type = literal_type(items)
        except CalculationError as error:
            errors.append(node_error(node, str(error)))
    elif mapping_kind(items) is not None:
        try:
            item_type = _loop_source_type(items, sources)
            if (
                item_type
                and not item_type.many
                and item_type.kind
                not in {
                    "json",
                    "array",
                    "records",
                    "string_array",
                    "multi_enum",
                    "multi_email",
                    "multi_url",
                    "multi_phone",
                }
            ):
                errors.append(
                    node_error(node, "Foreach requires a list, not a scalar value")
                )
        except CalculationError as error:
            errors.append(node_error(node, str(error)))
    if (
        item_type
        and item_type.many
        and item_type.kind in {"relation", "record_id"}
        and len(item_type.objects) == 1
        and item_type.objects[0] in decisions
    ):
        nested.update(_record_sources("currentRecord", decisions[item_type.objects[0]]))
    if item_type and item_type.kind == "records" and len(item_type.objects) == 1:
        key = item_type.objects[0]
        nested.update(_record_sources("item", decisions[key]))
    elif item_type and item_type.many:
        nested["item"] = replace(item_type, many=False)
        nested.update({f"item.{key}": column for key, column in item_type.columns})
    elif item_type and item_type.kind in {
        "string_array",
        "multi_enum",
        "multi_url",
        "multi_email",
        "multi_phone",
    }:
        nested["item"] = ValueType(
            {
                "string_array": "short_text",
                "multi_enum": "enum",
                "multi_url": "url",
                "multi_email": "email",
                "multi_phone": "phone",
            }[item_type.kind]
        )
    return nested


def trigger_inputs(
    definition: Definition, current: RecordDecision
) -> dict[str, ValueType]:
    result = {
        "input.records": ValueType("records", (current.definition.key,), many=True)
    }
    action = definition.trigger.config.get("action")
    single = (
        definition.trigger.kind != "action"
        or not isinstance(action, dict)
        or Action.model_validate(action).scope == "record"
    )
    if single:
        result.update(
            _record_sources(
                "input.record", current, relations=definition.trigger.kind != "purge"
            )
        )
        result["input.recordId"] = ValueType("record_id", (current.definition.key,))
        _trigger_aliases(result)
        result["trigger"] = ValueType("json")
        result["trigger.recordId"] = result["input.recordId"]
    return result


def _record_sources(
    root: str, current: RecordDecision, *, relations: bool = True
) -> dict[str, ValueType]:
    result: dict[str, ValueType] = {
        root: ValueType("json"),
        f"{root}.id": ValueType("record_id", (current.definition.key,)),
        f"{root}.version": ValueType("integer"),
        f"{root}.objectKey": ValueType("short_text"),
        f"{root}.modelRevision": ValueType("short_text"),
        f"{root}.deletedAt": ValueType("datetime"),
    }
    for field in readable_fields(current.definition):
        if (
            field.api_read
            and not field.archived
            and current.field_readable(field.key)
            and (relations or field.type not in {"relation", "relation_many"})
        ):
            result[workflow_field_path(root, field)] = field_type(current, field.key)
    return result


def _trigger_aliases(sources: dict[str, ValueType]) -> None:
    for path, value in tuple(sources.items()):
        if path.startswith("input.record.values."):
            sources[f"trigger.{path.removeprefix('input.record.values.')}"] = value
        elif path.startswith("input.record."):
            sources[f"trigger.{path.removeprefix('input.record.')}"] = value


def object_keys(graph: Graph) -> set[str]:
    keys: set[str] = set()
    for node in graph.nodes:
        key = node.config.get("objectKey")
        if isinstance(key, str):
            keys.add(key)
        try:
            fields = human_fields(node)
        except (RecordError, ValidationError):
            # Rehearsal reports malformed human fields alongside other nodes.
            fields = ()
        for field in fields:
            for entry in (field, *field.columns):
                keys.update(entry.allowed_objects)
        if node.body:
            keys.update(object_keys(node.body))
    return keys


def operation_objects(definition: Definition) -> frozenset[str] | None:
    """Conservative domain for publication validation and trigger delivery."""
    keys = object_keys(definition.graph)
    if definition.trigger.object_key:
        keys.add(definition.trigger.object_key)

    def collect(graph: Graph) -> bool:
        for node in graph.nodes:
            if node.kind in {
                "create",
                "read",
                "update",
                "delete",
                "restore",
                "relate",
                "unrelate",
            } and not isinstance(node.config.get("objectKey"), str):
                return False
            for field in ("sourceObject", "targetObject"):
                value = node.config.get(field)
                if value is not None:
                    if not isinstance(value, str):
                        return False
                    keys.add(value)
            if node.body and not collect(node.body):
                return False
        return True

    return frozenset(keys) if collect(definition.graph) else None


def human_fields(node: Node) -> tuple[HumanField, ...]:
    if node.kind not in {"form", "approval"}:
        return ()
    return prepare_form(node).spec.fields


def node_outputs(
    node: Node, decisions: dict[str, RecordDecision]
) -> dict[str, ValueType]:
    root = f"steps.{node.id}"
    sources: dict[str, ValueType] = {root: ValueType("json")}
    key = str(node.config.get("objectKey", ""))
    if node.kind in {"create", "read", "update", "restore"} and key in decisions:
        current = decisions[key]
        if node.kind == "read" and not node.config.get("recordId"):
            sources[f"{root}.items"] = ValueType("records", (key,), many=True)
            sources[f"{root}.total"] = ValueType("integer")
        else:
            if node.kind == "read":
                sources[f"{root}.workflowContext.pendingRequests"] = ValueType(
                    "integer"
                )
            sources.update(_record_sources(root, current))
    for field in human_fields(node):
        sources[f"{root}.{field.key}"] = human_type(field)
    if node.kind == "approval":
        sources[f"{root}.approved"] = ValueType("boolean")
        sources[f"{root}.comment"] = ValueType("long_text")
    if node.kind == "foreach" and node.body:
        sources[root] = _iteration_result(node.body, decisions)
    sources.update(_auxiliary_outputs(node, root, key))
    return sources


def _iteration_result(body: Graph, decisions: dict[str, RecordDecision]) -> ValueType:
    fallback = ValueType("json", many=True)
    if any(
        node.kind == "condition"
        and not all(body.successor(node.id, port) for port in ("true", "false"))
        for node in body.nodes
    ):
        return fallback
    leaves = [
        node
        for node in body.nodes
        if not any(edge.source == node.id for edge in body.edges)
    ]
    if not leaves or any(node.kind != "end" for node in leaves):
        return fallback
    sources = {
        path: kind
        for node in body.nodes
        for path, kind in node_outputs(node, decisions).items()
    }
    types: set[ValueType] = set()
    for leaf in leaves:
        value = leaf.config.get("result")
        if mapping_kind(value) is None:
            return fallback
        try:
            types.add(mapping_type(value, sources))
        except CalculationError:
            return fallback
    if len(types) != 1:
        return fallback
    scalar = types.pop()
    return fallback if scalar.many else replace(scalar, many=True)


def _auxiliary_outputs(node: Node, root: str, key: str) -> dict[str, ValueType]:
    sources: dict[str, ValueType] = {}
    if node.kind == "http":
        sources[f"{root}.status"] = ValueType("integer")
        sources[f"{root}.body"] = ValueType("json")
        sources[f"{root}.contentType"] = ValueType("short_text")
    if node.kind == "condition":
        sources[root] = ValueType("boolean")
    if node.kind in {"relate", "unrelate", "delete"}:
        sources[f"{root}.id"] = ValueType("record_id", (key,))
        sources[f"{root}.objectKey"] = ValueType("short_text")
        sources[f"{root}.deleted" if node.kind == "delete" else f"{root}.changed"] = (
            ValueType("boolean")
        )
        if node.kind != "delete":
            sources[f"{root}.version"] = ValueType("integer")
    return sources


def validate_node(
    node: Node, decisions: dict[str, RecordDecision], sources: dict[str, ValueType]
) -> None:
    for path in references(node.config):
        validate_record_reference(path, sources, decisions)
    _validate_mappings(node, decisions, sources)
    key = str(node.config.get("objectKey", ""))
    if key in decisions and node.kind in {
        "create",
        "read",
        "update",
        "delete",
        "restore",
        "relate",
        "unrelate",
    }:
        current = decisions[key]
        if node.kind != "create" and node.config.get("recordId") is not None:
            check_reference(
                node.config["recordId"], ValueType("record_id", (key,)), sources
            )
        if node.kind in {"relate", "unrelate"}:
            check_reference(
                node.config.get("targetId"),
                ValueType("record_id", (str(node.config.get("targetObject", "")),)),
                sources,
            )
        values = node.config.get("values", {})
        if node.kind in {"create", "update"} and isinstance(values, dict):
            errors: list[str] = []
            for name, value in values.items():

                def field_value(key: str = name, literal: JsonValue = value) -> None:
                    target = field_type(current, key)
                    if not check_reference(literal, target, sources):
                        validate_literal(current, key, literal)

                capture(errors, field_value)
            if errors:
                fail_value("; ".join(errors))


def _validate_mappings(
    node: Node, decisions: dict[str, RecordDecision], sources: dict[str, ValueType]
) -> None:
    current_key = node.config.get("objectKey")
    selected = decisions.get(current_key) if isinstance(current_key, str) else None
    targets = node_targets(
        node, (lambda name: field_type(selected, name)) if selected else None
    )
    for path, value in mappings(node.config):
        target = targets.get(path, ValueType("json"))
        if path in targets or mapping_kind(value) != "$ref":
            check_reference(value, target, sources)


def validate_literal(decision: RecordDecision, key: str, value: JsonValue) -> None:
    field = decision.definition.field(key)
    if field.type not in {"relation", "relation_many"}:
        decode(field, value)
        return
    if references(value):
        fail_value("Map a typed relation value as a whole")
    if decision.graph is None:
        fail_value("Relation metadata is unavailable")
    relation = decision.graph.endpoint(decision.definition.key, key)
    reverse = (
        relation.source.key != decision.definition.key
        or relation.spec.source_field != key
    )
    replacement_from_value(
        RelationEndpoint(
            relation,
            RecordReference(decision.definition.key, UUID(int=0)),
            reverse=reverse,
        ),
        value,
    )
