"""Transport-independent graph validation, including branch-safe references."""

from __future__ import annotations

import hashlib
from typing import TYPE_CHECKING, Literal, Self

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    PrivateAttr,
    model_validator,
)

from mp_crm.calculations.errors import CalculationError
from mp_crm.core.workflows.definition_codec import encode_definition
from mp_crm.core.workflows.errors import invalid
from mp_crm.core.workflows.expressions import mapping_kind, mapping_references

if TYPE_CHECKING:
    from mp_crm.core.workflows.form_templates import PreparedForm

MAX_NODES = 200


class WorkflowModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Position(WorkflowModel):
    x: float = Field(default=0, allow_inf_nan=False)
    y: float = Field(default=0, allow_inf_nan=False)


class Node(WorkflowModel):
    id: str = Field(pattern=r"^[a-zA-Z][a-zA-Z0-9_-]{0,63}$")
    kind: Literal[
        "trigger",
        "create",
        "read",
        "update",
        "delete",
        "restore",
        "relate",
        "unrelate",
        "condition",
        "call",
        "foreach",
        "http",
        "approval",
        "form",
        "end",
    ]
    label: str = Field(min_length=1, max_length=120)
    position: Position = Field(default_factory=Position)
    config: dict[str, JsonValue] = Field(default_factory=dict)
    body: Graph | None = None
    _form: PreparedForm | None = PrivateAttr(default=None)

    def prepared_form(self) -> PreparedForm | None:
        return self._form

    def install_form(self, form: PreparedForm) -> None:
        self._form = form


class Edge(WorkflowModel):
    source: str
    target: str
    port: Literal["next", "true", "false"] = "next"


class Trigger(WorkflowModel):
    kind: Literal[
        "create",
        "read",
        "update",
        "delete",
        "restore",
        "purge",
        "relate",
        "unrelate",
        "action",
        "subworkflow",
        "webhook",
        "schedule",
        "field_date",
        "pipeline_transition",
    ]
    object_key: str | None = None
    config: dict[str, JsonValue] = Field(default_factory=dict)


class Graph(WorkflowModel):
    nodes: tuple[Node, ...] = Field(min_length=1, max_length=MAX_NODES)
    edges: tuple[Edge, ...] = Field(max_length=MAX_NODES * 2)
    _nodes: dict[str, Node] = PrivateAttr(default_factory=dict[str, Node])
    _successors: dict[tuple[str, str], str] = PrivateAttr(
        default_factory=dict[tuple[str, str], str]
    )
    _start_id: str = PrivateAttr(default="")

    @model_validator(mode="after")
    def validate_graph(self) -> Self:
        nodes = {node.id: node for node in self.nodes}
        if len(nodes) != len(self.nodes):
            invalid("Node IDs must be unique")
        starts = [node.id for node in self.nodes if node.kind == "trigger"]
        if len(starts) != 1:
            invalid("A graph needs exactly one trigger")
        outgoing: dict[str, set[str]] = {key: set() for key in nodes}
        incoming: dict[str, set[str]] = {key: set() for key in nodes}
        ports: dict[str, set[str]] = {key: set() for key in nodes}
        for edge in self.edges:
            if edge.source not in nodes or edge.target not in nodes:
                invalid("An edge references a missing node")
            if edge.port in ports[edge.source]:
                invalid("Only one connection per output port is allowed")
            ports[edge.source].add(edge.port)
            outgoing[edge.source].add(edge.target)
            incoming[edge.target].add(edge.source)
        for node in self.nodes:
            expected: set[str] = (
                {"true", "false"}
                if node.kind == "condition"
                else set()
                if node.kind == "end"
                else {"next"}
            )
            if not ports[node.id] <= expected:
                invalid(f"Invalid output ports on {node.id}")
            if (node.kind == "foreach") != (node.body is not None):
                invalid("Only foreach nodes require a body graph")
        order = _order(nodes, incoming, outgoing, starts[0])
        _references(nodes, incoming, order, starts[0])
        self._install_indexes(nodes, starts[0])
        return self

    def _install_indexes(self, nodes: dict[str, Node], start_id: str) -> None:
        self._nodes = nodes
        self._successors = {
            (edge.source, edge.port): edge.target for edge in self.edges
        }
        self._start_id = start_id

    def restore_prepared_indexes(self) -> None:
        """Hydrate lookup tables after trusted wire decoding, without recompiling.

        The producer already checked DAG ordering and reference semantics. These
        bounded structural checks only prevent ambiguous/missing lookup keys.
        Nested graphs are hydrated by the decoder before their containing node.
        """
        nodes = {node.id: node for node in self.nodes}
        starts = [node.id for node in self.nodes if node.kind == "trigger"]
        keys = {(edge.source, edge.port) for edge in self.edges}
        if (
            len(nodes) != len(self.nodes)
            or len(starts) != 1
            or len(keys) != len(self.edges)
            or any(
                edge.source not in nodes or edge.target not in nodes
                for edge in self.edges
            )
        ):
            message = "Invalid prepared workflow graph indexes"
            raise ValueError(message)
        self._install_indexes(nodes, starts[0])

    def node(self, node_id: str) -> Node:
        node = self._nodes.get(node_id)
        if node is None:
            invalid("Checkpoint references a missing node")
        return node

    def start(self) -> Node:
        return self.node(self._start_id)

    def successor(self, node_id: str, port: str = "next") -> str | None:
        return self._successors.get((node_id, port))


class Definition(WorkflowModel):
    format_version: Literal[1] = 1
    name: str = Field(min_length=1, max_length=120)
    trigger: Trigger
    graph: Graph

    def checksum(self) -> str:
        encoded = encode_definition(self.model_dump(mode="json"))
        return hashlib.sha256(encoded.encode()).hexdigest()


def references(value: JsonValue) -> tuple[str, ...]:
    if isinstance(value, dict):
        if mapping_kind(value) is not None:
            try:
                return mapping_references(value)
            except CalculationError as error:
                return invalid(str(error))
        return tuple(ref for item in value.values() for ref in references(item))
    if isinstance(value, list):
        return tuple(ref for item in value for ref in references(item))
    return ()


def _order(
    nodes: dict[str, Node],
    incoming: dict[str, set[str]],
    outgoing: dict[str, set[str]],
    start: str,
) -> list[str]:
    pending = [key for key in nodes if not incoming[key]]
    order: list[str] = []
    remaining = {key: set(value) for key, value in incoming.items()}
    while pending:
        key = pending.pop()
        order.append(key)
        for target in outgoing[key]:
            remaining[target].remove(key)
            if not remaining[target]:
                pending.append(target)
    if len(order) != len(nodes) or not order or order[0] != start:
        invalid("Graph must be connected and acyclic; use foreach for loops")
    return order


def _references(
    nodes: dict[str, Node], incoming: dict[str, set[str]], order: list[str], start: str
) -> None:
    dominators: dict[str, set[str]] = {}
    for key in order:
        parents = incoming[key]
        if key != start and not parents:
            invalid("Unreachable node")
        available: set[str] = (
            set[str].intersection(*(dominators[p] | {p} for p in parents))
            if parents
            else set()
        )
        dominators[key] = available
        for reference in references(nodes[key].config):
            path = reference.split(".")
            if path[0] not in {
                "input",
                "steps",
                "item",
                "index",
                "trigger",
                "parent",
                "currentRecord",
            }:
                invalid("Unknown value source")
            if path[0] == "steps" and (len(path) <= 1 or path[1] not in available):
                invalid(f"Reference is not available on every path to {key}")
