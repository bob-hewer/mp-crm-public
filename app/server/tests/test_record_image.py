"""Service image identity and protected lifecycle."""

from uuid import uuid4

import pytest

from mp_crm.records.codec import decode, encode
from mp_crm.records.definitions import parse_definition
from mp_crm.records.errors import DefinitionError, ValueValidationError
from mp_crm.records.schema_change import plan_changes


def image_definition(mode: str = "avatar") -> dict[str, object]:
    return {
        "formatVersion": 2,
        "key": "ImageExample",
        "titleField": "name",
        "fields": {
            "name": {"type": "short_text"},
            "recordImage": {
                "type": "image",
                "archived": mode == "none",
                "config": {"mode": mode},
            },
        },
    }


def image_payload() -> dict[str, object]:
    return {
        "original": str(uuid4()),
        "variants": {str(size): str(uuid4()) for size in (64, 128, 256, 1024)},
        "crop": {"x": 0.1, "y": 0.2, "size": 0.5},
    }


def test_image_round_trip_and_display_archive_keep_field_identity() -> None:
    before = parse_definition(image_definition())
    value = image_payload()
    assert encode(decode(before.field("recordImage"), value)) == value
    archived = plan_changes(before, parse_definition(image_definition("none")))
    restored = plan_changes(
        archived.definition, parse_definition(image_definition("cover"))
    )
    assert not archived.deletions
    assert not restored.additions
    assert restored.definition.field("recordImage").id == before.field("recordImage").id


def test_image_cannot_be_deleted_even_with_explicit_field_confirmation() -> None:
    before = parse_definition(image_definition("none"))
    after = parse_definition(
        {
            "formatVersion": 2,
            "key": "ImageExample",
            "titleField": "name",
            "fields": {"name": {"type": "short_text"}},
        }
    )
    with pytest.raises(DefinitionError, match="service image"):
        plan_changes(
            before,
            after,
            confirmed_field_ids=frozenset({before.field("recordImage").id}),
        )


@pytest.mark.parametrize(
    "replacement", ["bad", {}, {"original": str(uuid4()), "variants": {}, "crop": {}}]
)
def test_invalid_image_payload_is_rejected(replacement: object) -> None:
    with pytest.raises(ValueValidationError):
        decode(parse_definition(image_definition()).field("recordImage"), replacement)


def test_out_of_bounds_crop_is_rejected() -> None:
    value = image_payload()
    value["crop"] = {"x": 0.8, "y": 0, "size": 0.5}
    with pytest.raises(ValueValidationError, match="outside"):
        decode(parse_definition(image_definition()).field("recordImage"), value)
