"""Infer outputs and reject cycles in one Formula/Lookup/Rollup dependency graph."""

from __future__ import annotations

from dataclasses import dataclass, replace
from typing import TYPE_CHECKING

from mp_crm.calculations.condition_contract import calculation_conditions
from mp_crm.calculations.errors import CalculationError, CalculationLimitError
from mp_crm.calculations.excel import compile_excel
from mp_crm.calculations.parser import parse
from mp_crm.calculations.paths import resolve_path
from mp_crm.calculations.type_checker import check, compatible, kind
from mp_crm.records.field_catalogue import readable_field, readable_fields
from mp_crm.records.filters import DynamicFilter, iter_filters
from mp_crm.records.immutable_values import FrozenDict, PublishedGraph
from mp_crm.records.operation_scope import IDENTITY_OBJECTS
from mp_crm.relations.active_targets import active_targets
from mp_crm.relations.graph import PreparedRelations, RelationGraph

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from mp_crm.calculations.excel import ExcelExpression
    from mp_crm.calculations.expression_template import ExpressionTemplate
    from mp_crm.calculations.paths import CalculationPath, PathStep
    from mp_crm.calculations.specs import CalculationSpec
    from mp_crm.calculations.type_checker import CheckedProgram
    from mp_crm.records.filters import FilterNode
    from mp_crm.records.models import FieldDefinition, ObjectDefinition


MAX_PATH_HOPS = 2
MAX_DEPENDENCY_CHAIN = 32
MAX_TRANSITIVE_DEPENDENCIES = 256
MAX_DEPENDENCY_OBJECTS = 64
MAX_DIRECT_DEPENDENCIES = 48


@dataclass(frozen=True, slots=True)
class CalculationNode:
    object_key: str
    field_key: str
    spec: CalculationSpec
    program: CheckedProgram | None
    path: CalculationPath | None
    paths: tuple[tuple[str, CalculationPath], ...]
    filter_paths: tuple[tuple[str, CalculationPath], ...]
    dependencies: frozenset[tuple[str, str]]
    filter_definition: ObjectDefinition | None = None
    filters: tuple[FilterNode, ...] = ()
    tag_programs: tuple[tuple[str, CheckedProgram], ...] = ()
    excel: ExcelExpression | None = None


@dataclass(frozen=True, slots=True)
class CalculationDependent:
    output: tuple[str, str]
    steps: tuple[PathStep, ...]


@dataclass(frozen=True, slots=True)
class PreparedCatalogue:
    definitions: tuple[ObjectDefinition, ...]
    nodes: dict[tuple[str, str], CalculationNode]
    fields: dict[tuple[str, str], FieldDefinition]
    dependents: dict[tuple[str, str], tuple[CalculationDependent, ...]]
    relations: PreparedRelations
    active_relations: PreparedRelations
    record_components: dict[str, frozenset[str]]
    calculation_components: dict[str, frozenset[str]]


class CalculationCatalogue(PublishedGraph):
    def prepared(self) -> PreparedCatalogue:
        """Export publication-owned results, never source for recompilation."""
        return PreparedCatalogue(
            self.definitions,
            self.nodes,
            self.fields,
            self._dependents,
            self.relations.prepared(),
            self.active_relations.prepared(),
            self.record_components,
            self.calculation_components,
        )

    @classmethod
    def from_prepared(
        cls, state: PreparedCatalogue, *, immutable: bool = False
    ) -> CalculationCatalogue:
        """Restore native checked results without parser/typechecker/graph work."""
        self = cls.__new__(cls)
        self.definitions = state.definitions
        self.objects = (
            FrozenDict({item.key: item for item in state.definitions})
            if immutable
            else {item.key: item for item in state.definitions}
        )
        self.fields = state.fields
        self.nodes = state.nodes
        self._dependents = state.dependents
        self.relations = RelationGraph.from_prepared(
            state.relations, immutable=immutable
        )
        self.active_relations = RelationGraph.from_prepared(
            state.active_relations, immutable=immutable
        )
        self.record_components = state.record_components
        self.calculation_components = state.calculation_components
        self._visiting = set()
        self.sealed = immutable
        return self

    def __init__(self, definitions: Sequence[ObjectDefinition]) -> None:
        self.objects = {item.key: item for item in definitions}
        self.relations = RelationGraph(definitions, include_archived_objects=True)
        self.nodes: dict[tuple[str, str], CalculationNode] = {}
        self.fields: dict[tuple[str, str], FieldDefinition] = {}
        self._visiting: set[tuple[str, str]] = set()
        for definition in definitions:
            for field in readable_fields(definition):
                self.field(definition.key, field.key)
        self.definitions = tuple(
            replace(
                definition,
                fields=tuple(
                    self.fields[(definition.key, field.key)]
                    for field in definition.fields
                ),
            )
            for definition in definitions
        )
        self.objects = {item.key: item for item in self.definitions}
        # Paths were checked while inference was in progress. Rebind their relation
        # descriptors to the final native result types before SQLAlchemy sees them.
        self.relations = RelationGraph(self.definitions, include_archived_objects=True)
        self.nodes = {
            address: replace(
                node,
                path=None if node.path is None else self._bound_path(node.path),
                paths=tuple(
                    (name, self._bound_path(path)) for name, path in node.paths
                ),
                filter_paths=tuple(
                    (name, self._bound_path(path)) for name, path in node.filter_paths
                ),
            )
            for address, node in self.nodes.items()
            if not self.objects[address[0]].archived
            and not self.fields[address].archived
        }
        self._dependents = _index_dependents(self.nodes)
        self.active_relations = RelationGraph(self.definitions)
        self.record_components = self._record_components()
        self.calculation_components = self._calculation_components()

    def _calculation_components(self) -> dict[str, frozenset[str]]:
        """Only paths reading another record require a calculation fence.

        Ordinary relation membership is part of mutation scope, not proof of a
        calculation dependency. Row-local formulas already share the canonical
        identity lock of their source mutation.
        """
        graph: dict[str, set[str]] = {}
        for node in self.nodes.values():
            paths = [path for _, path in (*node.paths, *node.filter_paths)]
            if node.path is not None:
                paths.append(node.path)
            for path in paths:
                for step in path.steps:
                    graph.setdefault(node.object_key, set()).add(step.object_key)
                    graph.setdefault(step.object_key, set()).add(node.object_key)
                    graph.setdefault(node.object_key, set()).add(step.target_key)
                    graph.setdefault(step.target_key, set()).add(node.object_key)
        return _connected_components(graph)

    def _record_components(self) -> dict[str, frozenset[str]]:
        """Compile operation fence membership once with the metadata generation."""
        graph: dict[str, set[str]] = {key: set() for key in self.objects}
        for definition in self.definitions:
            for relation in definition.relations:
                if relation.shared_tags:
                    continue
                if relation.task_contexts:
                    targets = tuple(
                        target.key
                        for target in active_targets(
                            self.relations.get(definition.key, relation.key)
                        )
                    )
                else:
                    targets = (
                        relation.allowed_targets
                        if relation.target is None
                        else (relation.target,)
                    )
                for target in targets:
                    if (
                        definition.key not in IDENTITY_OBJECTS
                        and target not in IDENTITY_OBJECTS
                    ):
                        graph[definition.key].add(target)
                        graph[target].add(definition.key)
        for node in self.nodes.values():
            for dependency, _ in node.dependencies:
                graph[node.object_key].add(dependency)
                graph[dependency].add(node.object_key)
        return _connected_components(graph)

    def dependents(
        self, object_key: str, field_key: str
    ) -> tuple[CalculationDependent, ...]:
        """Direct output dependencies and routes from output owner to input owner."""
        return self._dependents.get((object_key, field_key), ())

    def _bound_path(self, path: CalculationPath) -> CalculationPath:
        return replace(
            path,
            steps=tuple(
                replace(
                    step,
                    relation=self.relations.get(
                        step.relation.source.key, step.relation.spec.key
                    ),
                )
                for step in path.steps
            ),
        )

    def field(self, object_key: str, field_key: str) -> FieldDefinition:
        address = (object_key, field_key)
        if address in self.fields:
            return self.fields[address]
        if address in self._visiting:
            error_message = "Cycle in Formula/Lookup/Rollup dependencies"
            raise CalculationError(error_message)
        field = readable_field(self.objects[object_key], field_key)
        if not field.computed:
            self.fields[address] = field
            return field
        if len(self._visiting) >= MAX_DEPENDENCY_CHAIN:
            error_message = "Calculation dependency chain exceeds 32 fields"
            raise CalculationLimitError(error_message)
        self._visiting.add(address)
        result, node = self._compile_field(object_key, field)
        expanded = set(node.dependencies)
        formula_source = node.spec.authored_expression
        # Older publications inferred clock dependence from their source spelling.
        has_clock_call = (
            node.program is not None and node.program.clock_dependent
            if formula_source.strict_arithmetic
            else "elapsedSeconds" in formula_source.source
        )
        clock_dependent = has_clock_call or any(
            isinstance(item, DynamicFilter)
            and item.operand.context
            in {"current_date", "current_datetime", "current_year"}
            for item in iter_filters(node.filters)
        )
        objects: set[str] = set()
        if node.path is not None:
            objects.add(node.path.target_key)
        for _, path in (*node.paths, *node.filter_paths):
            objects.update(step.target_key for step in path.steps)
        if node.path is not None:
            objects.update(step.target_key for step in node.path.steps)
        for dependency in node.dependencies:
            resolved = self.field(*dependency)
            clock_dependent = clock_dependent or resolved.clock_dependent
            expanded.update(resolved.dependencies)
            objects.update(resolved.dependency_objects)
        if (
            len(expanded) > MAX_TRANSITIVE_DEPENDENCIES
            or len(objects) > MAX_DEPENDENCY_OBJECTS
        ):
            error_message = (
                "Transitive calculation dependencies exceed the bounded graph budget"
            )
            raise CalculationLimitError(error_message)
        _require_clock_storage(result, clock_dependent=clock_dependent)
        result = replace(
            result,
            clock_dependent=clock_dependent,
            dependencies=tuple(sorted(expanded)),
            dependency_objects=tuple(sorted(objects)),
        )
        self._visiting.remove(address)
        self.fields[address] = result
        self.nodes[address] = node
        return result

    def _compile_field(
        self, object_key: str, field: FieldDefinition
    ) -> tuple[FieldDefinition, CalculationNode]:
        try:
            return self._compile(object_key, field)
        except CalculationError as error:
            if error.configuration_field is None and field.calculation is not None:
                section = (
                    "formula" if field.calculation.kind == "formula" else "calculation"
                )
                error.configuration_field = (object_key, field.key, section)
            raise

    def _compile(
        self, source: str, field: FieldDefinition
    ) -> tuple[FieldDefinition, CalculationNode]:
        spec = field.calculation
        if spec is None:
            error_message = "Missing calculation definition"
            raise CalculationError(error_message)
        if spec.kind == "lookup" and spec.mode != "sync" and field.storage == "virtual":
            message = "Copied Lookup requires stored column storage"
            raise CalculationError(message)
        paths: dict[str, CalculationPath] = {}
        filter_paths: dict[str, CalculationPath] = {}
        dependencies: set[tuple[str, str]] = set()

        def reference(name: str) -> str:
            return self._reference_value(source, name, paths, dependencies)

        program: CheckedProgram | None = None
        path: CalculationPath | None = None
        filter_definition: ObjectDefinition | None = None
        filters: tuple[FilterNode, ...] = ()
        tag_programs: dict[str, CheckedProgram] = {}
        excel = None
        if spec.template is not None:
            tag_programs = _expression_programs(spec.template, reference, paths)
            excel = _compile_excel_template(spec.template, reference, tag_programs)
            result_type = excel.result if excel is not None else "short_text"
            result = replace(
                field,
                result_type=result_type,
                result_config={"precision": 12} if result_type == "decimal" else {},
                query_search=field.query_search and result_type == "short_text",
            )
        elif spec.kind == "formula":
            program = check(parse(spec.authored_expression.program_source), reference)
            if not compatible(program.result, kind(field.type)):
                error_message = "Formula result type differs from the field type"
                raise CalculationError(error_message)
            result = field
        else:
            path = resolve_path(
                self.objects,
                self.relations,
                source,
                spec.path,
                collection=spec.aggregate == "count",
            )
            if not path.steps:
                error_message = "Lookup/Rollup requires a relation path"
                raise CalculationError(error_message)
            dependencies.update(path.dependencies)
            terminal = (
                self.field(path.target_key, path.field_key) if path.field_key else None
            )
            value_type, config = derived_result(spec, path, terminal)
            result = replace(field, result_type=value_type, result_config=config)
            if spec.filters:
                filter_definition, filters = self._conditions(
                    spec, path, filter_paths, dependencies
                )
        if len(dependencies) > MAX_DIRECT_DEPENDENCIES:
            error_message = "Calculation dependency graph exceeds the field budget"
            raise CalculationError(error_message)
        node = CalculationNode(
            source,
            field.key,
            spec,
            program,
            path,
            tuple(paths.items()),
            tuple(filter_paths.items()),
            frozenset(dependencies),
            filter_definition,
            filters,
            tuple(tag_programs.items()),
            excel,
        )
        return result, node

    def _conditions(
        self,
        spec: CalculationSpec,
        path: CalculationPath,
        filter_paths: dict[str, CalculationPath],
        dependencies: set[tuple[str, str]],
    ) -> tuple[ObjectDefinition, tuple[FilterNode, ...]]:
        def filter_field(name: str) -> FieldDefinition:
            resolved = resolve_path(self.objects, self.relations, path.target_key, name)
            if (
                len(path.steps) + len(resolved.steps) > MAX_PATH_HOPS
                or resolved.field_key is None
            ):
                message = "Rollup condition exceeds its bounded related field path"
                raise CalculationError(message)
            filter_paths[name] = resolved
            dependencies.update(resolved.dependencies)
            return self.field(resolved.target_key, resolved.field_key or "")

        definition, filters = calculation_conditions(
            spec.filters, self.objects[path.target_key], filter_field
        )
        for item in iter_filters(filters):
            if filter_paths[item.field].many:
                message = (
                    "The compared field must be scalar; "
                    "use collections as in/not_in operands"
                )
                raise CalculationError(message)
            if (
                isinstance(item, DynamicFilter)
                and item.operand.expression is not None
                and any(filter_paths[path].many for path in item.operand.paths)
            ):
                message = "Scalar expressions require to-one field paths"
                raise CalculationError(message)
            if (
                isinstance(item, DynamicFilter)
                and item.operand.path
                and filter_paths[item.operand.path].many
                and item.operator not in {"in", "not_in"}
            ):
                message = "Collection operands require in or not_in"
                raise CalculationError(message)
        return definition, filters

    def _reference_value(
        self,
        source: str,
        name: str,
        paths: dict[str, CalculationPath],
        dependencies: set[tuple[str, str]],
        *,
        prefix: CalculationPath | None = None,
    ) -> str:
        path = resolve_path(self.objects, self.relations, source, name)
        if prefix is None:
            if path.many:
                message = "Formula references cannot traverse to-many relations"
                raise CalculationError(message)
        elif path.many or len(prefix.steps) + len(path.steps) > MAX_PATH_HOPS:
            message = "Rollup filter exceeds the two-hop path limit"
            raise CalculationError(message)
        paths[name] = path
        dependencies.update(path.dependencies)
        if path.field_key is None:
            message = (
                "Formula reference has no value field"
                if prefix is None
                else "Filter reference has no value"
            )
            raise CalculationError(message)
        return self.field(path.target_key, path.field_key).value_type

    def affected(self, object_keys: frozenset[str]) -> frozenset[str]:
        """Conservative reverse dependency closure for bounded synchronous rebuilds."""
        result = set(object_keys)
        changed = True
        while changed:
            changed = False
            for address, node in self.nodes.items():
                if address[0] not in result and any(
                    key in result for key, _ in node.dependencies
                ):
                    result.add(address[0])
                    changed = True
        return frozenset(key for key, _ in self.nodes if key in result)


def _compile_excel_template(
    template: ExpressionTemplate,
    reference: Callable[[str], str],
    programs: dict[str, CheckedProgram],
) -> ExcelExpression | None:
    if template.source is None:
        return None
    tag_types = {
        tag.id: kind(reference(tag.path))
        if tag.kind == "field"
        else programs[tag.id].result
        if tag.kind == "formula"
        else "number"
        if tag.kind == "number"
        else "string"
        for tag in template.tags
    }
    return compile_excel(template.source, tag_types)


def _expression_programs(
    template: ExpressionTemplate,
    reference: Callable[[str], str],
    paths: dict[str, CalculationPath],
) -> dict[str, CheckedProgram]:
    programs: dict[str, CheckedProgram] = {}
    for tag in template.tags:
        if tag.kind == "date":
            reference("createdAt")
        elif tag.kind == "field":
            if kind(reference(tag.path)) == "array":
                message = "Expression tags require scalar values"
                raise CalculationError(message)
            if tag.mode == "copy_on_relation_change" and not paths[tag.path].steps:
                message = "A relation-change tag requires a relation path"
                raise CalculationError(message)
        elif tag.kind == "formula":
            if "elapsedSeconds" in tag.expression:
                message = "A stored expression cannot use elapsedSeconds"
                raise CalculationError(message)
            program = check(parse(tag.expression), reference)
            if program.result == "array":
                message = "Expression tags require scalar values"
                raise CalculationError(message)
            programs[tag.id] = program
    return programs


def _index_dependents(
    nodes: dict[tuple[str, str], CalculationNode],
) -> dict[tuple[str, str], tuple[CalculationDependent, ...]]:
    result: dict[tuple[str, str], list[CalculationDependent]] = {}
    for address, node in nodes.items():
        inputs: dict[tuple[str, str], list[CalculationDependent]] = {}
        paths = [path for _, path in node.paths]
        if node.path is not None:
            paths.append(node.path)
            paths.extend(
                replace(path, steps=node.path.steps + path.steps)
                for _, path in node.filter_paths
            )
        for path in paths:
            for dependency, steps in _path_inputs(path):
                dependent = CalculationDependent(address, steps)
                entries = inputs.setdefault(dependency, [])
                if dependent not in entries:
                    entries.append(dependent)
        for dependency, entries in inputs.items():
            result.setdefault(dependency, []).extend(entries)
    return {key: tuple(entries) for key, entries in result.items()}


def _path_inputs(
    path: CalculationPath,
) -> tuple[tuple[tuple[str, str], tuple[PathStep, ...]], ...]:
    result: list[tuple[tuple[str, str], tuple[PathStep, ...]]] = []
    if path.field_key is not None:
        result.append(((path.target_key, path.field_key), path.steps))
    for index, step in enumerate(path.steps):
        before, after = path.steps[:index], path.steps[: index + 1]
        result.append(((step.object_key, step.field_key), before))
        relation = step.relation
        result.append(
            (
                (relation.source.key, relation.spec.source_field),
                after if step.reverse else before,
            )
        )
        target = step.object_key if step.reverse else step.target_key
        inverse = relation.spec.inverse_field(target)
        if inverse is not None:
            result.append(
                (
                    (target, inverse),
                    before if step.reverse else after,
                )
            )
    return tuple(result)


def derived_result(
    spec: CalculationSpec,
    path: CalculationPath,
    source: FieldDefinition | None,
) -> tuple[str, dict[str, object]]:
    if spec.aggregate == "count":
        return "integer", {}
    if source is None:
        error_message = "Calculation requires a terminal value"
        raise CalculationError(error_message)
    field_type = source.value_type
    config = dict(
        source.result_config
        if source.type in {"lookup", "rollup", "expression"}
        else source.config
    )
    if spec.kind == "lookup":
        return _lookup_result(path, field_type, config)
    return _rollup_result(spec, path, field_type, config)


def _lookup_result(
    path: CalculationPath, field_type: str, config: dict[str, object]
) -> tuple[str, dict[str, object]]:
    if not path.many:
        return field_type, config
    result = {
        "short_text": "string_array",
        "uuid": "string_array",
        "auto_number": "string_array",
        "long_text": "string_array",
        "url": "multi_url",
        "email": "multi_email",
        "phone": "multi_phone",
        "multi_email": "multi_email",
        "multi_phone": "multi_phone",
        "enum": "multi_enum",
        "string_array": "string_array",
        "multi_url": "multi_url",
        "multi_enum": "multi_enum",
    }.get(field_type)
    if result is None:
        error_message = "To-many numeric/date/boolean Lookup has no array field type"
        raise CalculationError(error_message)
    return result, {
        key: value
        for key, value in config.items()
        if key in {"options", "allowCustomOptions", "defaultCountry", "displayFormat"}
    }


def _rollup_result(
    spec: CalculationSpec,
    path: CalculationPath,
    field_type: str,
    config: dict[str, object],
) -> tuple[str, dict[str, object]]:
    if not path.many:
        error_message = "Rollup requires a collection path"
        raise CalculationError(error_message)
    if spec.aggregate == "count_distinct":
        if field_type in {
            "string_array",
            "multi_url",
            "multi_enum",
            "multi_email",
            "multi_phone",
        }:
            error_message = "COUNT DISTINCT requires a scalar value"
            raise CalculationError(error_message)
        return "integer", {}
    numeric = field_type in {"integer", "decimal", "currency"}
    if spec.aggregate in {"sum", "avg"} and not numeric:
        error_message = "SUM/AVG require numeric values and exclude duration"
        raise CalculationError(error_message)
    if (
        spec.aggregate in {"min", "max"}
        and not numeric
        and field_type not in {"date", "datetime", "duration"}
    ):
        error_message = "MIN/MAX require numeric, date/datetime or duration values"
        raise CalculationError(error_message)
    if spec.aggregate in {"sum", "avg"}:
        config.pop("min", None)
        config.pop("max", None)
    return (
        "decimal" if spec.aggregate == "avg" and field_type == "integer" else field_type
    ), config


def _connected_components(graph: dict[str, set[str]]) -> dict[str, frozenset[str]]:
    result: dict[str, frozenset[str]] = {}
    for root in graph:
        if root in result:
            continue
        members, pending = {root}, [root]
        while pending:
            for target in graph[pending.pop()]:
                if target not in members:
                    members.add(target)
                    pending.append(target)
        component = frozenset(members)
        result.update((key, component) for key in members)
    return result


def _require_clock_storage(field: FieldDefinition, *, clock_dependent: bool) -> None:
    if clock_dependent and not field.virtual:
        message = "Time-dependent calculations require virtual storage"
        raise CalculationError(message)
