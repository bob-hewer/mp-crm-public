"""Canonical source fingerprints stay content-based across warm reads."""

import hashlib
import json
from dataclasses import replace
from unittest.mock import patch

from mp_crm.records.schema_plan import source_digest
from tests.test_effective_acl_cache import definition_with_fields


def test_digest_hit_avoids_decode_and_changed_source_is_not_stale() -> None:
    definition = definition_with_fields(17)
    expected = hashlib.sha256(
        json.dumps(
            [(definition.key, json.loads(definition.snapshot))],
            ensure_ascii=False,
            sort_keys=True,
            separators=(",", ":"),
        ).encode()
    ).hexdigest()
    assert source_digest((definition,)) == expected
    with patch("mp_crm.records.schema_plan.json.loads", side_effect=AssertionError):
        assert source_digest((replace(definition),)) == expected
    reformatted = replace(
        definition, snapshot=json.dumps(json.loads(definition.snapshot), indent=2)
    )
    assert source_digest((reformatted,)) == expected
    changed = definition_with_fields(18)
    assert source_digest((changed,)) != expected
    other = replace(changed, key="Other")
    assert source_digest((definition, other)) == source_digest((other, definition))
