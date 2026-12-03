"""An inactive metadata candidate must prove its content against the current stamp."""

import json
from dataclasses import replace
from typing import TYPE_CHECKING, cast
from uuid import uuid4

import pytest

from mp_crm.core.cache.applied_domain import AppliedDomain, applied_domain
from mp_crm.core.cache.metadata_snapshot import (
    MetadataWireSnapshot,
    decode_metadata_snapshot,
    encode_metadata_snapshot,
    metadata_snapshot_key,
)
from mp_crm.records.definitions import parse_definition
from mp_crm.records.models import AppliedPublicationStamp

if TYPE_CHECKING:
    from typing import Literal


def domain_fixture(key: str = "StampExample") -> AppliedDomain:
    return applied_domain(
        (
            parse_definition(
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text", "required": True},
                        "value": {"type": "short_text"},
                    },
                }
            ),
        )
    )


def stamp_fixture(
    domain: AppliedDomain, generation: int = 1
) -> AppliedPublicationStamp:
    return AppliedPublicationStamp(
        generation, domain.source_revision, domain.identity_revision
    )


@pytest.mark.parametrize("value", [True, 1.0, "1", None, 0, -1])
def test_stamp_generation_requires_positive_integer(value: object) -> None:
    with pytest.raises(ValueError, match="positive integer"):
        replace(stamp_fixture(domain_fixture()), generation=cast("int", value))


@pytest.mark.parametrize("value", [True, 1.0, "1", None, 0, 2])
def test_stamp_format_requires_integer_one(value: object) -> None:
    with pytest.raises(ValueError, match="integer 1"):
        replace(
            stamp_fixture(domain_fixture()), format_version=cast("Literal[1]", value)
        )


@pytest.mark.parametrize("member", ["source_revision", "identity_revision"])
@pytest.mark.parametrize(
    "value", [None, 42, "", "a" * 63, "a" * 65, "A" * 64, "g" * 64]
)
def test_stamp_requires_full_lowercase_proofs(member: str, value: object) -> None:
    with pytest.raises(ValueError, match="lowercase SHA256"):
        replace(stamp_fixture(domain_fixture()), **{member: value})


def test_decode_uses_only_stamp_and_restores_current_source_and_applied_ids() -> None:
    original = domain_fixture()
    stamp = stamp_fixture(original)
    payload = encode_metadata_snapshot("applied", stamp, original)
    # The consumer only has the PG scalar stamp, not the producer's definitions.
    current = decode_metadata_snapshot(payload, "applied", stamp)
    assert current is not None
    assert current == original
    assert current is not original
    assert current.definitions[0] is not original.definitions[0]


def test_returning_to_same_proof_uses_new_generation_and_rejects_older_candidate() -> (
    None
):
    original = domain_fixture()
    old = stamp_fixture(original)
    after_aba = replace(old, generation=3)
    assert metadata_snapshot_key("applied", old) != metadata_snapshot_key(
        "applied", after_aba
    )
    assert (
        decode_metadata_snapshot(
            encode_metadata_snapshot("applied", old, original), "applied", after_aba
        )
        is None
    )


@pytest.mark.parametrize("change", ["source", "identity", "definitions", "stamp"])
def test_encoder_rejects_forged_or_stale_producer_proof(change: str) -> None:
    domain = domain_fixture()
    stamp = stamp_fixture(domain)
    if change == "source":
        domain = replace(domain, source_revision="a" * 64)
    elif change == "identity":
        domain = replace(domain, identity_revision="a" * 64)
    elif change == "definitions":
        domain = replace(
            domain, definitions=(replace(domain.definitions[0], id=uuid4()),)
        )
    else:
        stamp = replace(stamp, identity_revision="a" * 64)
    with pytest.raises(ValueError, match="producer domain"):
        encode_metadata_snapshot("applied", stamp, domain)


@pytest.mark.parametrize(
    "change",
    [
        "missing-field",
        "extra-field",
        "duplicate-field-key",
        "duplicate-field-id",
        "source-key",
        "wire-key",
        "valid-source-change",
        "invalid-source-schema",
    ],
)
def test_correct_headers_do_not_establish_content_proof(change: str) -> None:
    domain = domain_fixture()
    stamp = stamp_fixture(domain)
    wire = MetadataWireSnapshot.model_validate_json(
        encode_metadata_snapshot("applied", stamp, domain)
    )
    item = wire.objects[0]
    if change == "missing-field":
        item = item.model_copy(update={"fields": item.fields[:1]})
    elif change == "extra-field":
        extra = item.fields[0].model_copy(update={"key": "extra", "id": uuid4()})
        item = item.model_copy(update={"fields": (*item.fields, extra)})
    elif change == "duplicate-field-key":
        item = item.model_copy(update={"fields": (*item.fields, item.fields[0])})
    elif change == "duplicate-field-id":
        item = item.model_copy(
            update={
                "fields": (
                    item.fields[0],
                    item.fields[1].model_copy(update={"id": item.fields[0].id}),
                )
            }
        )
    elif change == "wire-key":
        item = item.model_copy(update={"key": "Another"})
    else:
        source = item.snapshot
        if change == "source-key":
            source = source.replace("StampExample", "Another")
        elif change == "valid-source-change":
            source = source.replace(
                '"value":{"type":"short_text"}', '"value":{"type":"integer"}'
            )
        else:
            source = source.replace("short_text", "unknown_type")
        assert source != item.snapshot
        item = item.model_copy(update={"snapshot": source})
    corrupt = wire.model_copy(update={"objects": (item,)}).model_dump_json().encode()
    assert decode_metadata_snapshot(corrupt, "applied", stamp) is None


@pytest.mark.parametrize(
    ("member", "value"),
    [
        ("format_version", 1),
        ("publication_format_version", True),
        ("publication_format_version", 2),
        ("publication_generation", True),
        ("publication_generation", 1.0),
        ("publication_generation", 0),
        ("publication_generation", -1),
    ],
)
def test_unknown_or_noninteger_wire_proof_is_a_miss(member: str, value: object) -> None:
    domain = domain_fixture()
    stamp = stamp_fixture(domain)
    wire = MetadataWireSnapshot.model_validate_json(
        encode_metadata_snapshot("applied", stamp, domain)
    )
    document = cast("dict[str, object]", json.loads(wire.model_dump_json()))
    document[member] = value
    corrupt = json.dumps(document).encode()
    assert decode_metadata_snapshot(corrupt, "applied", stamp) is None


def test_legacy_wire_one_is_a_miss() -> None:
    stamp = stamp_fixture(domain_fixture())
    assert (
        decode_metadata_snapshot(
            b'{"format_version":1,"kind":"applied-metadata",'
            b'"resource":"applied","publication_revision":"published-1",'
            b'"objects":[]}',
            "applied",
            stamp,
        )
        is None
    )
