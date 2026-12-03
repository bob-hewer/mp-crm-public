"""Polymorphic endpoints reuse ordinary values and concrete calculation paths."""

from __future__ import annotations

from datetime import UTC, datetime
from typing import cast
from uuid import uuid4

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.calculations.errors import CalculationError
from mp_crm.calculations.paths import resolve_path
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import Permission, PolicyState
from mp_crm.core.access.relation_access import require_endpoint_read
from mp_crm.core.access.relation_filter_scope import relation_filter_scope
from mp_crm.core.access.relation_hydration import RelationHydration, hydration_endpoints
from mp_crm.core.access.relation_metadata import relation_value_schema
from mp_crm.core.workflows.reference_types import field_type
from mp_crm.core.workflows.value_types import ValueType
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import RecordResult
from mp_crm.relations.graph import RelationGraph
from mp_crm.relations.models import RecordReference, RelationEndpoint
from mp_crm.relations.replacements import replacement_from_value
from mp_crm.relations.writer import RelationPlan, changed_relation_fields

TWO_HOPS = 2


def mapping(value: object) -> dict[str, object]:
    assert isinstance(value, dict)
    return cast("dict[str, object]", value)


def runtime_documents(*, many: bool = False) -> list[dict[str, object]]:
    return [
        {
            "formatVersion": 2,
            "key": "PolyItem",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "amount": {"type": "integer"},
                "link": {"type": "relation_many" if many else "relation"},
            },
            "relations": {
                "link": {
                    "kind": "polymorphic_to_many" if many else "polymorphic_to_one",
                    "sourceField": "link",
                    "allowedTargets": ["PolyOrder", "PolyContact"],
                    "targetEndpoints": {
                        "PolyOrder": {"key": "items", "field": "items"},
                        "PolyContact": {"key": "services", "field": "services"},
                    },
                }
            },
        },
        {
            "formatVersion": 2,
            "key": "PolyOrder",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "amount": {"type": "integer"},
                "items": {"type": "relation_many"},
                "contact": {"type": "relation"},
            },
            "relations": {
                "contact": {
                    "kind": "many_to_one",
                    "sourceField": "contact",
                    "target": "PolyContact",
                }
            },
        },
        {
            "formatVersion": 2,
            "key": "PolyContact",
            "titleField": "name",
            "fields": {
                "name": {"type": "short_text", "required": True},
                "amount": {"type": "integer"},
                "services": {"type": "relation_many"},
            },
        },
    ]


def runtime_graph(*, many: bool = False) -> RelationGraph:
    return RelationGraph(tuple(map(parse_definition, runtime_documents(many=many))))


def decision_for(graph: RelationGraph, key: str) -> RecordDecision:
    return RecordDecision(
        graph.definition(key), PolicyState(0, ()), administrator=True, graph=graph
    )


@pytest.mark.parametrize("many", [False, True])
def test_forward_typed_and_inverse_plain_values_share_one_relation(
    *, many: bool
) -> None:
    graph = runtime_graph(many=many)
    relation = graph.get("PolyItem", "link")
    source = RecordReference("PolyItem", uuid4())
    order = RecordReference("PolyOrder", uuid4())
    forward = RelationEndpoint(relation, source)
    reverse = RelationEndpoint(relation, order, reverse=True)
    typed = {"objectKey": "PolyOrder", "recordId": str(order.record_id)}
    assert replacement_from_value(forward, [typed] if many else typed).targets == (
        order,
    )
    assert replacement_from_value(reverse, [str(source.record_id)]).targets == (source,)
    assert field_type(decision_for(graph, "PolyItem"), "link") == ValueType(
        "relation", ("PolyOrder", "PolyContact"), many=many, polymorphic=True
    )
    assert field_type(decision_for(graph, "PolyOrder"), "items") == ValueType(
        "relation", ("PolyItem",), many=True
    )


def test_second_target_schema_descriptor_and_hydration_use_its_inverse_field() -> None:
    graph = runtime_graph()
    decision = decision_for(graph, "PolyContact")
    field = decision.definition.field("services")
    schema = relation_value_schema(decision, field)
    assert schema["items"] == {"type": "string", "format": "uuid"}
    projected = AuthorizedMetadata.project(decision)
    assert projected["relations"] == [
        {
            "sourceObject": "PolyItem",
            "key": "link",
            "field": "services",
            "kind": "polymorphic_to_one",
            "direction": "reverse",
            "relatedObjects": ["PolyItem"],
            "cardinality": "many",
        }
    ]
    assert hydration_endpoints(decision, RelationHydration(("services",))) == {
        "services": (graph.get("PolyItem", "link"), True)
    }


def test_forward_changes_invalidate_the_exact_inverse_fields() -> None:
    graph = runtime_graph()
    relation = graph.get("PolyItem", "link")
    source = RecordReference("PolyItem", uuid4())
    order = RecordReference("PolyOrder", uuid4())
    contact = RecordReference("PolyContact", uuid4())
    now = datetime.now(UTC)
    row = RecordResult("PolyItem", source.record_id, 1, now, now, None, {})
    fields = changed_relation_fields(
        (RelationPlan(RelationEndpoint(relation, source), row, (order,), (contact,)),)
    )
    assert fields == {
        source: frozenset({"link", "updatedAt", "updatedBy", "version"}),
        order: frozenset({"items", "updatedAt", "updatedBy", "version"}),
        contact: frozenset({"services", "updatedAt", "updatedBy", "version"}),
    }


def test_forward_calculation_qualifier_selects_a_type_without_spending_a_hop() -> None:
    graph = runtime_graph()
    definitions = {
        key: graph.definition(key) for key in ("PolyItem", "PolyOrder", "PolyContact")
    }
    path = resolve_path(definitions, graph, "PolyItem", "link.PolyOrder.contact.name")
    assert path.target_key == "PolyContact"
    assert path.field_key == "name"
    assert len(path.steps) == TWO_HOPS
    assert [(step.target_key, step.reverse, step.many) for step in path.steps] == [
        ("PolyOrder", False, False),
        ("PolyContact", False, False),
    ]
    assert ("PolyOrder", "items") in path.dependencies
    assert ("PolyContact", "services") not in path.dependencies


@pytest.mark.parametrize("path", ["link.name", "link.Unknown.name"])
def test_forward_calculation_never_infers_an_unqualified_or_unknown_type(
    path: str,
) -> None:
    graph = runtime_graph()
    definitions = {
        key: graph.definition(key) for key in ("PolyItem", "PolyOrder", "PolyContact")
    }
    with pytest.raises(CalculationError, match="target"):
        resolve_path(definitions, graph, "PolyItem", path)


def test_reverse_calculation_is_an_ordinary_collection_and_tracks_source_changes() -> (
    None
):
    documents = runtime_documents()
    mapping(documents[2]["fields"])["total"] = {
        "type": "rollup",
        "config": {"calculation": {"path": "services.amount", "aggregate": "sum"}},
    }
    catalogue = CalculationCatalogue(tuple(map(parse_definition, documents)))
    node = catalogue.nodes[("PolyContact", "total")]
    assert node.path is not None
    assert node.path.target_key == "PolyItem"
    assert node.path.many
    assert node.dependencies == frozenset(
        {("PolyContact", "services"), ("PolyItem", "link"), ("PolyItem", "amount")}
    )
    assert any(
        dependent.output == ("PolyContact", "total")
        for dependent in catalogue.dependents("PolyItem", "link")
    )


def test_count_uses_the_selected_polymorphic_collection() -> None:
    documents = runtime_documents(many=True)
    mapping(documents[0]["fields"])["orderCount"] = {
        "type": "rollup",
        "config": {"calculation": {"path": "link.PolyOrder", "aggregate": "count"}},
    }
    catalogue = CalculationCatalogue(tuple(map(parse_definition, documents)))
    node = catalogue.nodes[("PolyItem", "orderCount")]
    assert node.path is not None
    assert node.path.target_key == "PolyOrder"
    assert node.path.field_key is None
    assert len(node.path.steps) == 1
    assert node.dependencies == frozenset(
        {("PolyItem", "link"), ("PolyOrder", "items")}
    )


@pytest.mark.parametrize("denied", [None, "feature", "task", "contexts"])
def test_declared_task_inverse_retains_managed_context_read_requirements(
    denied: str | None,
) -> None:
    documents = runtime_documents()
    documents[0] = {
        "formatVersion": 2,
        "key": "Task",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "contexts": {"type": "relation_many"},
        },
        "relations": {
            "contexts": {
                "kind": "polymorphic_to_many",
                "sourceField": "contexts",
                "taskContexts": True,
                "targetEndpoints": {
                    "PolyOrder": {"key": "tasks", "field": "items"},
                    "PolyContact": {"key": "tasks", "field": "services"},
                },
            }
        },
    }
    documents[2]["ui"] = {"tasksEnabled": denied != "feature"}
    graph = RelationGraph(tuple(map(parse_definition, documents)))
    endpoint = RelationEndpoint(
        graph.get("Task", "contexts"),
        RecordReference("PolyContact", uuid4()),
        reverse=True,
    )
    decision = RecordDecision(
        graph.definition("PolyContact"),
        PolicyState(
            0,
            (
                Permission("$admin.crm", "read", "all"),
                Permission("PolyContact", "read", "all"),
                Permission("Task", "read", "denied" if denied == "task" else "all"),
                Permission(
                    "Task",
                    "read",
                    "denied" if denied == "contexts" else "all",
                    "contexts",
                ),
            ),
        ),
        administrator=False,
        graph=graph,
    )
    if denied is None:
        require_endpoint_read(decision, endpoint)
        scope = relation_filter_scope(decision, "services")
        assert scope.reverse
        assert {key for key, _ in scope.targets} == {endpoint.relation.source.id}
    else:
        with pytest.raises(AccessDeniedError):
            require_endpoint_read(decision, endpoint)
        with pytest.raises(AccessDeniedError):
            relation_filter_scope(decision, "services")
