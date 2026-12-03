"""Calculation locks follow real record paths, independently of write scope."""

from typing import cast

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.records.definitions import parse_definition
from tests.test_calculations_metadata import relation_documents, scalar_document


def test_local_formulas_need_no_cross_record_calculation_component() -> None:
    catalogue = CalculationCatalogue(
        [
            parse_definition(
                scalar_document({"enabled": True, "expression": "quantity * price"})
            )
        ]
    )
    assert catalogue.nodes
    assert catalogue.calculation_components == {}
    assert catalogue.record_components == {"CalcScalar": frozenset({"CalcScalar"})}


def test_ordinary_relations_extend_mutation_scope_without_calculation_fences() -> None:
    documents = relation_documents()
    project = cast("dict[str, object]", documents[0]["fields"])
    item = cast("dict[str, object]", documents[1]["fields"])
    for field in ("total", "paidTotal", "names", "count"):
        del project[field]
    del item["projectName"]
    catalogue = CalculationCatalogue([parse_definition(item) for item in documents])
    assert catalogue.calculation_components == {}
    assert catalogue.record_components["CalcItem"] == frozenset(
        {"CalcItem", "CalcProject"}
    )


def test_cross_record_paths_fence_only_their_actual_dependency_component() -> None:
    documents = relation_documents()
    catalogue = CalculationCatalogue(
        [
            *(parse_definition(item) for item in documents),
            parse_definition(
                scalar_document({"enabled": True, "expression": "quantity * price"})
            ),
        ]
    )
    component = frozenset({"CalcItem", "CalcProject"})
    assert catalogue.calculation_components == {
        "CalcItem": component,
        "CalcProject": component,
    }
