"""Published native values are shared safely; authoring copies stay independent."""

import json
from copy import deepcopy
from typing import cast
from unittest.mock import patch

import pytest

from mp_crm.records.catalogue_cache import freeze_catalogue
from mp_crm.records.immutable_values import FrozenDict, FrozenList
from mp_crm.records.prepared_codec import decode_prepared, encode_prepared
from tests.test_prepared_metadata import prepared_fixture


def test_sealed_graph_preserves_aliases_and_serializes_without_mutable_leaves() -> None:
    stamp, original = prepared_fixture()
    original.definitions[0].fields[0].config["nested"] = {"items": ["original"]}
    frozen = freeze_catalogue(original)
    field = frozen.definitions[0].fields[0]
    assert isinstance(field.config, FrozenDict)
    nested = cast("dict[str, object]", field.config["nested"])
    assert isinstance(nested, FrozenDict)
    items = cast("list[object]", nested["items"])
    assert isinstance(items, FrozenList)
    with pytest.raises(TypeError, match="immutable"):
        cast("list[object]", items).append("changed")
    with pytest.raises(TypeError, match="immutable"):
        field.config.update({"changed": True})
    with pytest.raises(TypeError, match="immutable"):
        frozen.nodes = {}
    with pytest.raises(TypeError, match="immutable"):
        frozen.sealed = False
    with pytest.raises(TypeError, match="immutable"):
        frozen.relations.sealed = False
    assert json.loads(json.dumps(nested)) == {"items": ["original"]}
    copied = deepcopy(cast("dict[str, object]", nested))
    copied_items = cast("list[object]", copied["items"])
    copied_items.append("editable")
    assert items == ["original"]
    assert deepcopy(frozen) is frozen
    with patch(
        "mp_crm.records.catalogue_cache.freeze_native", side_effect=AssertionError
    ):
        for _ in range(1000):
            assert freeze_catalogue(frozen) is frozen
    for node in frozen.nodes.values():
        for _, path in node.paths:
            for step in path.steps:
                assert step.relation is frozen.relations.get(
                    step.relation.source.key, step.relation.spec.key
                )
    restored = decode_prepared(stamp, encode_prepared(stamp, frozen))
    assert restored is not None
    assert restored.prepared() == frozen.prepared()


@pytest.mark.parametrize("method", ["clear", "popitem"])
def test_mutable_container_operations_are_rejected(method: str) -> None:
    with pytest.raises(TypeError, match="immutable"):
        getattr(FrozenDict({"one": 1}), method)()


def test_sequence_mutation_and_augmented_assignments_are_rejected() -> None:
    values = FrozenList([1, 2])
    mapping = FrozenDict({"one": 1})
    with pytest.raises(TypeError, match="immutable"):
        values[0] = 3
    with pytest.raises(TypeError, match="immutable"):
        del values[:]
    with pytest.raises(TypeError, match="immutable"):
        values += [3]
    with pytest.raises(TypeError, match="immutable"):
        mapping |= {"two": 2}
