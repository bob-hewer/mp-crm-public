"""Reusable form structures from an immutable workflow node configuration."""

from dataclasses import dataclass
from functools import lru_cache

from pydantic import JsonValue, TypeAdapter

from mp_crm.core.workflows.definition import Graph, Node
from mp_crm.core.workflows.definition_codec import encode_definition
from mp_crm.core.workflows.errors import invalid
from mp_crm.core.workflows.expressions import symbolic
from mp_crm.core.workflows.human_models import HumanSpec
from mp_crm.core.workflows.mock_arguments import mock_arguments
from mp_crm.core.workflows.values import resolve_bound

_CONFIG = TypeAdapter(dict[str, JsonValue])


@dataclass(frozen=True)
class PreparedForm:
    spec: HumanSpec
    dynamic: dict[str, JsonValue]

    def render(self, context: dict[str, JsonValue], binding: JsonValue) -> HumanSpec:
        if not self.dynamic:
            return self.spec
        values = resolve_bound(self.dynamic, context, binding)
        if not isinstance(values, dict):
            return invalid("Invalid form substitutions")
        # Already validated nested fields and collections are reused by Pydantic.
        original = {
            field.alias or key: getattr(self.spec, key)
            for key, field in HumanSpec.model_fields.items()
        }
        return HumanSpec.model_validate({**original, **values})


@lru_cache(maxsize=256)
def _prepare(kind: str, encoded: str) -> PreparedForm:
    config = _CONFIG.validate_json(encoded)
    sample = mock_arguments(config)
    return PreparedForm(
        HumanSpec.for_step(kind, sample),
        {key: value for key, value in config.items() if symbolic(value)},
    )


def first_inline(graph: Graph) -> Node | None:
    successor = graph.successor(graph.start().id)
    node = graph.node(successor) if successor else None
    return (
        node
        if node and node.kind == "form" and node.config.get("delivery") == "inline"
        else None
    )


def preview_form(node: Node) -> dict[str, JsonValue]:
    """Only public presentation, before a concrete run supplies its text."""

    form = prepare_form(node)
    spec = form.spec.model_dump(
        mode="json", by_alias=True, exclude={"assignee_id", "approval_choices"}
    )
    for key in ("description", "title"):
        if key in form.dynamic:
            spec[key] = node.label if key == "title" else ""
    if "fields" in form.dynamic:
        raw = node.config.get("fields")
        spec["fields"] = _preview_fields(
            raw if isinstance(raw, list) else [], spec["fields"]
        )
    return spec


def _preview_fields(
    raw: list[JsonValue], fields: list[dict[str, JsonValue]]
) -> list[JsonValue]:
    for index, (config, field) in enumerate(zip(raw, fields, strict=True)):
        if not isinstance(config, dict):
            return []
        for key in ("key", "label"):
            if symbolic(config.get(key)):
                field[key] = f"_pending_{index}" if key == "key" else "…"
        if any(
            symbolic(value)
            for key, value in config.items()
            if key not in {"key", "label", "columns"}
        ):
            return []
        columns = config.get("columns")
        if isinstance(columns, list):
            rendered = field.get("columns", [])
            if isinstance(rendered, list):
                field["columns"] = _preview_fields(
                    columns, [item for item in rendered if isinstance(item, dict)]
                )
    return list(fields)


def prepare_form(node: Node) -> PreparedForm:
    ready = node.prepared_form()
    if ready is None:
        ready = _prepare(node.kind, encode_definition(node.config))
        node.install_form(ready)
    return ready
