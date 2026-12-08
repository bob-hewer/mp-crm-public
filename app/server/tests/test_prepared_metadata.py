"""Prepared wire round trips native results without invoking any compiler."""

import asyncio
import json
from dataclasses import replace
from decimal import Decimal
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy.ext.asyncio import create_async_engine

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.records.catalogue_cache import freeze_catalogue
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.prepared_codec import decode_prepared, encode_prepared
from mp_crm.records.registry import Registry
from mp_crm.records.schema_plan import identity_digest, source_digest
from mp_crm.relations.graph import RelationGraph
from tests.test_calculations_metadata import relation_documents, scalar_document


def prepared_fixture() -> tuple[AppliedPublicationStamp, CalculationCatalogue]:
    definitions = [
        parse_definition(document)
        for document in [
            *relation_documents(),
            scalar_document(
                {
                    "enabled": True,
                    "expression": {"source": "{{ quantity * 1.25 }}", "version": 2},
                }
            ),
        ]
    ]
    catalogue = CalculationCatalogue(definitions)
    return (
        AppliedPublicationStamp(
            1,
            source_digest(catalogue.definitions),
            identity_digest(catalogue.definitions),
        ),
        catalogue,
    )


def test_prepared_roundtrip_has_no_compiler_and_preserves_native_results() -> None:
    stamp, original = prepared_fixture()
    original.definitions[0].fields[0].config["nested"] = {"price": Decimal("1.25")}
    payload = encode_prepared(stamp, original)
    with (
        patch.object(CalculationCatalogue, "__init__", side_effect=AssertionError),
        patch.object(
            CalculationCatalogue, "_record_components", side_effect=AssertionError
        ),
        patch.object(RelationGraph, "__init__", side_effect=AssertionError),
        patch("mp_crm.calculations.catalogue.parse", side_effect=AssertionError),
        patch("mp_crm.calculations.catalogue.check", side_effect=AssertionError),
        patch(
            "mp_crm.records.definitions.parse_definition", side_effect=AssertionError
        ),
    ):
        restored = decode_prepared(stamp, payload)
        assert restored is not None
        assert restored.prepared() == original.prepared()
        first, second = freeze_catalogue(restored), freeze_catalogue(restored)
        assert first.nodes == second.nodes
        assert first.active_relations.all() == original.active_relations.all()
    with pytest.raises(TypeError, match="immutable"):
        first.definitions[0].fields[0].config["changed"] = True
    with pytest.raises(TypeError, match="immutable"):
        first.nodes.clear()
    assert second.nodes
    assert "changed" not in second.definitions[0].fields[0].config
    for node in restored.nodes.values():
        for _, path in node.paths:
            for step in path.steps:
                assert step.relation is restored.relations.get(
                    step.relation.source.key, step.relation.spec.key
                )


@pytest.mark.parametrize(
    "payload", [b"{}", b"null", b"[]", b"broken", b'{"format":true}']
)
def test_malformed_prepared_payload_is_a_miss(payload: bytes) -> None:
    stamp, _ = prepared_fixture()
    assert decode_prepared(stamp, payload) is None


def test_other_generation_and_identity_cannot_restore() -> None:
    stamp, catalogue = prepared_fixture()
    payload = encode_prepared(stamp, catalogue)
    assert decode_prepared(replace(stamp, generation=2), payload) is None
    assert decode_prepared(replace(stamp, identity_revision="0" * 64), payload) is None


def test_unknown_constructor_and_reference_cycles_are_rejected() -> None:
    stamp, catalogue = prepared_fixture()
    payload = encode_prepared(stamp, catalogue)
    # Known envelope/proof does not grant an arbitrary class loader.
    invalid: list[tuple[object, object]] = [
        (["ref", 0], [[999, {}]]),
        (["ref", 0], [[0, {"definitions": ["ref", 0]}]]),
        (["ref", True], []),
        (["fraction", 1, 0], []),
    ]
    for root, pool in invalid:
        raw = json.loads(payload)
        raw["root"], raw["pool"] = root, pool
        assert decode_prepared(stamp, json.dumps(raw).encode()) is None


def test_close_cancels_running_and_queued_workers() -> None:
    async def scenario() -> None:
        registry = Registry()
        engine = create_async_engine("postgresql+psycopg://unused/unused")
        started = asyncio.Event()

        async def blocked(_engine: object) -> None:
            started.set()
            await asyncio.Event().wait()

        try:
            with patch.object(registry, "_warm", AsyncMock(side_effect=blocked)):
                first = registry.start_warm(engine)
                await started.wait()
                second = registry.start_warm(engine)
                await registry.close()
                assert first.cancelled()
                assert second.cancelled()
                assert registry.ready_stamp is None
        finally:
            await engine.dispose()

    asyncio.run(scenario())
