"""Portable sources bind once while preserving stored keys and historical options."""

from copy import deepcopy
from typing import cast
from unittest.mock import patch
from uuid import UUID

import pytest

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.cache.applied_domain import applied_domain
from mp_crm.core.cache.metadata_snapshot import (
    decode_metadata_snapshot,
    encode_metadata_snapshot,
)
from mp_crm.core.configuration.bundle import ConfigurationBundle, upgrade_bundle
from mp_crm.options.models import managed_catalog_identity, managed_item_identity
from mp_crm.options.publication import validate_catalog_changes
from mp_crm.options.sources import parse_catalogs, source_for_field
from mp_crm.orm.presentation.prepared_codec import PreparedPresentation
from mp_crm.orm.presentation.prepared_codec import decode as decode_presentation
from mp_crm.orm.presentation.prepared_codec import encode as encode_presentation
from mp_crm.records.codec import decode
from mp_crm.records.errors import DefinitionError
from mp_crm.records.models import AppliedPublicationStamp
from mp_crm.records.prepared_codec import decode_prepared, encode_prepared
from mp_crm.records.schema_plan import source_digest

CATALOG_ID = "b118cd8f-914d-41ac-a89f-e0bb08bb67b1"
ITEM_ID = "83f77d35-30e7-4640-87f7-056b275898ad"
OTHER_ITEM_ID = "7bfeea68-3246-4a37-8c27-0a986de6487b"


def catalog_document() -> dict[str, object]:
    return {
        "id": CATALOG_ID,
        "key": "shared_status",
        "label": "Shared status",
        "active": True,
        "items": [
            {"id": ITEM_ID, "key": "new", "label": "New", "order": -1},
            {"id": OTHER_ITEM_ID, "key": "old", "label": "Old", "active": False},
        ],
    }


def catalog_bundle() -> dict[str, object]:
    return {
        "formatVersion": 2,
        "catalogs": [catalog_document()],
        "entities": [
            {
                "formatVersion": 2,
                "key": "CatalogExample",
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text", "required": True},
                    "status": {
                        "type": "enum",
                        "config": {
                            "optionSource": {
                                "kind": "catalog",
                                "catalogId": CATALOG_ID,
                            },
                        },
                    },
                },
            }
        ],
        "layouts": [],
        "navigation": None,
        "translations": {},
    }


def test_v1_upgrade_is_pure_and_canonical_export_is_v4() -> None:
    source = catalog_bundle()
    source.pop("catalogs")
    source["formatVersion"] = 1
    entity = cast("list[dict[str, object]]", source["entities"])[0]
    cast("dict[str, object]", entity["fields"]).pop("status")
    before = deepcopy(source)
    upgraded = upgrade_bundle(source)
    assert source == before
    assert upgraded["catalogs"] == []
    assert upgraded["formatVersion"] == 4  # noqa: PLR2004 - format contract.
    assert upgraded["pipelines"] == []
    assert (
        ConfigurationBundle.parse(source).payload()
        == ConfigurationBundle.parse(upgraded).payload()
    )


def test_shared_options_are_bound_but_not_duplicated_in_source() -> None:
    bundle = ConfigurationBundle.parse(catalog_bundle())
    field = bundle.definitions[0].field("status")
    snapshot = source_for_field(field)
    assert [item.key for item in snapshot.items] == ["new", "old"]
    assert [item.active for item in snapshot.items] == [True, False]
    assert decode(field, "old") == "old"
    entities = cast("list[dict[str, object]]", bundle.payload()["entities"])
    fields = cast("dict[str, dict[str, object]]", entities[0]["fields"])
    assert fields["status"]["config"] == {
        "optionSource": {"kind": "catalog", "catalogId": CATALOG_ID},
    }
    assert ConfigurationBundle.parse(bundle.payload()).source == bundle.source


def test_bound_source_change_invalidates_stamp_with_stable_option_ids() -> None:
    before = ConfigurationBundle.parse(catalog_bundle())
    changed = before.payload()
    catalogs = cast("list[dict[str, object]]", changed["catalogs"])
    catalogs[0]["label"] = "Renamed source"
    after = ConfigurationBundle.parse(changed)
    assert source_digest(before.definitions) != source_digest(after.definitions)
    assert before.catalogs[0].id == after.catalogs[0].id
    assert before.catalogs[0].items == after.catalogs[0].items
    assert before.definitions[0].snapshot == after.definitions[0].snapshot


def test_catalog_snapshot_and_prepared_codec_restore_without_external_source() -> None:
    bundle = ConfigurationBundle.parse(catalog_bundle())
    definitions = bundle.definitions
    domain = applied_domain(definitions)
    stamp = AppliedPublicationStamp(1, domain.source_revision, domain.identity_revision)
    raw = encode_metadata_snapshot("catalog-test", stamp, domain)
    restored = decode_metadata_snapshot(raw, "catalog-test", stamp)
    assert restored is not None
    assert source_for_field(
        restored.definitions[0].field("status")
    ) == source_for_field(definitions[0].field("status"))
    native = encode_prepared(stamp, CalculationCatalogue(definitions))
    with patch(
        "mp_crm.records.definitions.parse_definition", side_effect=AssertionError
    ):
        prepared = decode_prepared(stamp, native)
    assert prepared is not None
    assert source_for_field(
        prepared.definitions[0].field("status")
    ) == source_for_field(definitions[0].field("status"))


@pytest.mark.parametrize(
    "mutation",
    ["delete_catalog", "rename_key", "delete_item", "rename_item_key", "replace_id"],
)
def test_catalog_publication_forbids_destructive_identity_changes(
    mutation: str,
) -> None:
    before = parse_catalogs([catalog_document()])
    raw = catalog_document()
    items = cast("list[dict[str, object]]", raw["items"])
    if mutation == "rename_key":
        raw["key"] = "renamed"
    elif mutation == "delete_item":
        items.pop()
    elif mutation == "rename_item_key":
        items[0]["key"] = "renamed"
    elif mutation == "replace_id":
        items[0]["id"] = "ed837a87-3ab3-4d9d-8ac9-57491e99e590"
    after = () if mutation == "delete_catalog" else parse_catalogs([raw])
    with pytest.raises(DefinitionError):
        validate_catalog_changes(before, after)


def test_deactivate_and_rename_preserve_ids_and_managed_owner_is_exclusive() -> None:
    original = catalog_document()
    original["owner"] = {
        "kind": "pipeline",
        "objectKey": "CatalogExample",
        "statusField": "status",
    }
    before = parse_catalogs([original])
    changed = deepcopy(original)
    changed["active"] = False
    changed["label"] = "Renamed"
    after = parse_catalogs([changed])
    with pytest.raises(DefinitionError, match="owner"):
        validate_catalog_changes(before, after)
    validate_catalog_changes(
        before,
        after,
        managed_owner={
            "kind": "pipeline",
            "objectKey": "CatalogExample",
            "statusField": "status",
        },
    )
    identity = managed_catalog_identity("CatalogExample", "status")
    assert managed_item_identity(identity, "new") == managed_item_identity(
        identity, "new"
    )
    assert managed_item_identity(identity, "new") != UUID(ITEM_ID)


@pytest.mark.parametrize(
    ("kind", "value"),
    [
        ("short_text", "Arbitrary typed text"),
        ("string_array", ["Old", "Arbitrary typed text"]),
    ],
)
def test_local_suggestions_do_not_restrict_text_storage(
    kind: str, value: object
) -> None:
    raw = catalog_bundle()
    entity = cast("list[dict[str, object]]", raw["entities"])[0]
    fields = cast("dict[str, object]", entity["fields"])
    fields["suggestion"] = {
        "type": kind,
        "config": {
            "options": [
                {
                    "id": ITEM_ID,
                    "key": "new",
                    "label": "New",
                    "active": False,
                    "icon": "check",
                    "description": "Hint",
                    "order": -2,
                }
            ]
        },
    }
    field = ConfigurationBundle.parse(raw).definitions[0].field("suggestion")
    decoded = decode(field, value)
    expected = tuple(cast("list[object]", value)) if isinstance(value, list) else value
    assert decoded == expected
    assert source_for_field(field).items[0].active is False


def test_catalog_item_ids_are_unique_across_sources() -> None:
    other = catalog_document() | {
        "id": "9900fb01-0453-4b11-95cd-c81734b75ad7",
        "key": "other",
    }
    with pytest.raises(DefinitionError, match="globally unique"):
        parse_catalogs([catalog_document(), other])


def test_prepared_resources_roundtrip_catalogs_and_reject_invalid_cache_items() -> None:
    resources: dict[str, object] = {
        "navigation": None,
        "translations": {},
        "sourceDigest": None,
        "catalogs": [catalog_document()],
    }
    prepared = PreparedPresentation("revision", {}, resources)
    assert decode_presentation(encode_presentation(prepared)).resources == resources
    resources["catalogs"] = [{"id": "invalid"}]
    with pytest.raises(ValueError, match="catalog"):
        decode_presentation(encode_presentation(prepared))
