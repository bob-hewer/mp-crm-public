"""Single-hop workflow references retain the source relation's ordinary identity."""

from dataclasses import replace

from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.workflows.definition import Graph, references
from mp_crm.core.workflows.reference_types import field_type
from mp_crm.core.workflows.value_types import ARRAY_ELEMENTS, ValueType
from mp_crm.records.field_catalogue import readable_fields


def related_paths(graph: Graph) -> set[str]:
    result: set[str] = set()
    for node in graph.nodes:
        for path in references(node.config):
            parts = path.split(".")
            root = parts[:-2]
            if (root and (root == ["trigger"] or root[-1] == "values")) or (
                root
                and parts[-2] != "values"
                and root[0] in {"input", "steps", "item", "currentRecord", "parent"}
            ):
                result.add(path)
        if node.body:
            result.update(related_paths(node.body))
    return result


def terminal_types(decision: RecordDecision) -> dict[str, ValueType]:
    if not decision.allows("read"):
        return {}
    fields = {
        field.key: field_type(decision, field.key)
        for field in readable_fields(decision.definition)
        if not field.archived
        and field.api_read
        and decision.field_readable(field.key)
        and field.type not in {"relation", "relation_many"}
    }
    fields["id"] = ValueType("record_id", (decision.definition.key,))
    return fields


def bind_related(
    paths: set[str], sources: dict[str, ValueType], decisions: dict[str, RecordDecision]
) -> None:
    for path in paths:
        base, terminal = path.rsplit(".", 1)
        source = sources.get(base)
        if (
            source is None
            or source.kind != "relation"
            or len(source.objects) != 1
            or source.polymorphic
        ):
            continue
        root = base.rsplit(".", 1)[0].removesuffix(".values")
        if root != "trigger" and root + ".id" not in sources:
            continue
        target = decisions.get(source.objects[0])
        value = terminal_types(target).get(terminal) if target else None
        if value and (
            not source.many or (not value.many and value.kind not in ARRAY_ELEMENTS)
        ):
            sources[path] = replace(value, many=source.many or value.many)
