"""Compiled cache copies preserve native metadata and isolate caller mutations."""

from dataclasses import replace
from unittest.mock import patch

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.records.catalogue_cache import CatalogueCache
from tests.test_cache_metadata_stamp import domain_fixture, stamp_fixture


def test_compiled_copies_are_isolated_and_do_not_recompile() -> None:
    domain = domain_fixture()
    stamp = stamp_fixture(domain)
    catalogue = CalculationCatalogue(domain.definitions)
    catalogue.definitions[0].fields[0].config["nested"] = {"items": ["original"]}
    cache = CatalogueCache()
    cache.put(stamp, catalogue)
    catalogue.definitions[0].fields[0].config["caller"] = ["mutable"]
    with patch.object(CalculationCatalogue, "__init__", side_effect=AssertionError):
        first = cache.get(stamp)
        second = cache.get(stamp)
    assert first is not None
    assert second is not None
    assert first is second
    assert "caller" not in first.definitions[0].fields[0].config
    nested = first.definitions[0].fields[0].config["nested"]
    assert isinstance(nested, dict)
    with pytest.raises(TypeError, match="immutable"):
        nested["items"] = ["changed"]
    assert second.definitions[0].fields[0].config["nested"] == {"items": ["original"]}
    with pytest.raises(TypeError, match="immutable"):
        first.definitions[0].fields[0].config["changed"] = True
    with pytest.raises(TypeError, match="immutable"):
        first.objects.clear()
    assert second.objects
    for key in ("createdAt", "updatedAt", "createdBy", "updatedBy"):
        assert first.field(first.definitions[0].key, key).storage == "envelope"
    assert "changed" not in second.definitions[0].fields[0].config


def test_capacity_and_bad_proof_leave_authoritative_fallback() -> None:
    domain = domain_fixture()
    stamp = stamp_fixture(domain)
    catalogue = CalculationCatalogue(domain.definitions)
    cache = CatalogueCache()
    bad = replace(stamp, identity_revision="0" * 64)
    cache.put(bad, catalogue)
    assert cache.get(bad) is None
    for generation in range(1, 6):
        cache.put(replace(stamp, generation=generation), catalogue)
    assert cache.get(stamp) is None
    assert cache.get(replace(stamp, generation=5)) is not None


def test_oversized_domain_bypasses_compiled_retention() -> None:
    domain = domain_fixture()
    stamp = stamp_fixture(domain)
    catalogue = CalculationCatalogue(domain.definitions)
    cache = CatalogueCache()
    with patch("mp_crm.records.catalogue_cache.MAX_CACHED_FIELDS", 0):
        cache.put(stamp, catalogue)
    assert cache.get(stamp) is None
