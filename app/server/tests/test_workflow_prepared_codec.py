"""Prepared transport restores executable graph indexes, including loop bodies."""

from __future__ import annotations

import sys
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest

from mp_crm.core.workflows.definition import Definition, Edge, Graph, Trigger
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.machine import Checkpoint, advance
from mp_crm.orm.workflows.prepared import PreparedWorkflowCatalogue
from mp_crm.orm.workflows.prepared_codec import decode, encode
from tests.test_workflow_checkpoints import loop_graph

if TYPE_CHECKING:
    from types import FrameType


@pytest.mark.parametrize("nested", [False, True])
def test_prepared_graph_indexes_survive_transport_without_graph_validation(
    *, nested: bool
) -> None:
    graph = loop_graph(nested=nested)
    definition = Definition(
        name="Transport", trigger=Trigger(kind="action", object_key="Item"), graph=graph
    )
    catalogue = PreparedWorkflowCatalogue()
    version = PublishedWorkflow(uuid4(), uuid4(), definition)
    catalogue.restore("test-revision", (version,), {})
    graph_validations = 0

    def profile(frame: FrameType, kind: str, _argument: object) -> None:
        nonlocal graph_validations
        if kind == "call" and frame.f_code is Graph.validate_graph.__code__:
            graph_validations += 1

    previous = sys.getprofile()
    sys.setprofile(profile)
    try:
        # Observe Pydantic's actual compiled-schema calls as a positive control.
        loop_graph(nested=nested)
        assert graph_validations > 0
        graph_validations = 0
        restored = decode(encode(catalogue)).matching("Item", ("action",))[0]
    finally:
        sys.setprofile(previous)
    assert graph_validations == 0
    assert restored == version
    # Beginning execution consults the prepared start index before Frame parsing.
    state = Checkpoint.begin(
        restored.definition.graph,
        {"rows": [[1, 2], [3]] if nested else [1, 2, 3]},
    )
    while state.status == "running":
        state = advance(state)
    assert state.status == "succeeded"
    assert state.result == ([[1, 2], [3]] if nested else [1, 2, 3])


@pytest.mark.parametrize(
    "fault", ["missing_trigger", "missing_target", "duplicate_port"]
)
def test_prepared_transport_rejects_ambiguous_graph_indexes(fault: str) -> None:
    graph = loop_graph()
    if fault == "missing_trigger":
        graph = graph.model_copy(update={"nodes": graph.nodes[1:]})
    elif fault == "missing_target":
        graph = graph.model_copy(
            update={"edges": (*graph.edges, Edge(source="end", target="missing"))}
        )
    else:
        graph = graph.model_copy(update={"edges": (*graph.edges, graph.edges[0])})
    definition = Definition.model_construct(
        name="Malformed", trigger=Trigger(kind="action", object_key="Item"), graph=graph
    )
    catalogue = PreparedWorkflowCatalogue()
    catalogue.restore("invalid", (PublishedWorkflow(uuid4(), uuid4(), definition),), {})
    with pytest.raises(ValueError, match="Invalid prepared workflow graph indexes"):
        decode(encode(catalogue))
