"""Preview hints reuse compiled calculation dependencies and hide denied inputs."""

from dataclasses import replace
from typing import cast

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.access.decision import RecordDecision
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.access.models import Permission
from mp_crm.records.definitions import parse_definition
from tests.test_calculations_metadata import relation_documents, scalar_document
from tests.workspace_access_support import crm_policy


def test_preview_inputs_come_from_compiled_transitive_dependencies() -> None:
    document = scalar_document({"enabled": True, "expression": "quantity * price"})
    source_fields = cast("dict[str, object]", document["fields"])
    source_fields["doubled"] = {
        "type": "decimal",
        "formula": {"enabled": True, "expression": "total * 2"},
    }
    catalogue = CalculationCatalogue([parse_definition(document)])
    definition = catalogue.objects["CalcScalar"]
    decision = RecordDecision(definition, crm_policy(1, ()), administrator=True)
    fields = cast(
        "list[dict[str, object]]", AuthorizedMetadata.project(decision)["fields"]
    )
    descriptors = {item["key"]: item for item in fields}
    assert descriptors["total"]["previewInputs"] == ["price", "quantity"]
    assert descriptors["doubled"]["previewInputs"] == ["price", "quantity", "total"]
    assert descriptors["name"]["previewInputs"] == []
    # A clock-dependent definition must not suppress recomputation on unrelated edits.
    clock = replace(definition.field("total"), clock_dependent=True)
    clock_definition = replace(
        definition,
        fields=tuple(
            clock if item.key == "total" else item for item in definition.fields
        ),
    )
    clock_fields = cast(
        "list[dict[str, object]]",
        AuthorizedMetadata.project(replace(decision, definition=clock_definition))[
            "fields"
        ],
    )
    assert (
        next(item for item in clock_fields if item["key"] == "total")["previewInputs"]
        is None
    )


def test_preview_metadata_never_discloses_denied_dependency_names() -> None:
    catalogue = CalculationCatalogue(
        [
            parse_definition(
                scalar_document({"enabled": True, "expression": "quantity * price"})
            )
        ]
    )
    decision = RecordDecision(
        catalogue.objects["CalcScalar"],
        crm_policy(
            1,
            (
                Permission("CalcScalar", "read", "all"),
                Permission("CalcScalar", "read", "denied", "price"),
            ),
        ),
    )
    descriptors = cast(
        "list[dict[str, object]]", AuthorizedMetadata.project(decision)["fields"]
    )
    total = next(item for item in descriptors if item["key"] == "total")
    assert total["previewInputs"] is None
    assert all(item["key"] != "price" for item in descriptors)


def test_relation_preview_inputs_only_publish_local_membership() -> None:
    catalogue = CalculationCatalogue(
        [parse_definition(item) for item in relation_documents()]
    )
    definition = catalogue.objects["CalcProject"]
    decision = RecordDecision(
        definition, crm_policy(1, ()), administrator=True, graph=catalogue.relations
    )
    fields = cast(
        "list[dict[str, object]]", AuthorizedMetadata.project(decision)["fields"]
    )
    descriptors = {item["key"]: item for item in fields}
    assert descriptors["total"]["previewInputs"] == ["items"]
    assert descriptors["paidTotal"]["previewInputs"] == ["items"]
