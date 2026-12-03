"""An archived definition cannot break unrelated runtime resource catalogues."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.models import Permission
from tests.test_access_postgres import (
    BUSINESS,
    assign_test_role,
    permission_rules,
    setup_access_scenario,
)
from tests.test_auth_postgres import run_http_scenario
from tests.test_metadata_lifecycle_http import ROOT, lifecycle, publication
from tests.test_option_catalogs import CATALOG_ID, catalog_document

if TYPE_CHECKING:
    from pathlib import Path

    import httpx

    from tests.test_access_postgres import Case
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
ARCHIVED = "ArchivedOptionExample"
PRIVATE = "UnreadableOptionExample"


async def assert_catalogues(
    client: httpx.AsyncClient, case: Case, *, present: bool
) -> None:
    for headers, administrator in (
        (case.admin_headers, True),
        (case.member_headers, False),
    ):
        catalog = await client.get("/api/metadata/objects", headers=headers)
        assert catalog.status_code == HTTPStatus.OK, catalog.text
        keys = {item["key"] for item in catalog.json()["objects"]}
        assert BUSINESS in keys
        assert (ARCHIVED in keys) is present
        translations = await client.get("/api/ui/translations/ru", headers=headers)
        assert translations.status_code == HTTPStatus.OK, translations.text
        entities = translations.json()["entities"]
        assert (ARCHIVED in entities) is present
        if not administrator:
            assert PRIVATE not in keys
            assert PRIVATE not in entities
            assert "secret" not in entities[BUSINESS]["fields"]
        if not present:
            single = await client.get(
                f"/api/metadata/objects/{ARCHIVED}", headers=headers
            )
            assert single.status_code == HTTPStatus.FORBIDDEN


def test_archived_conditional_object_is_omitted_without_breaking_catalogues(
    tmp_path: Path,
) -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        harness.settings.configuration_source_root = tmp_path
        case = await setup_access_scenario(client, harness)
        bundle = (
            await client.get(ROOT + "/export", headers=case.admin_headers)
        ).json()["bundle"]
        bundle["catalogs"] = [catalog_document()]
        bundle["entities"].extend(
            [
                {
                    "formatVersion": 2,
                    "key": ARCHIVED,
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text", "required": True},
                        "plan": {
                            "type": "enum",
                            "config": {
                                "optionSource": {
                                    "kind": "catalog",
                                    "catalogId": CATALOG_ID,
                                },
                                "optionRules": [
                                    {
                                        "conditions": [
                                            {
                                                "field": "name",
                                                "op": "eq",
                                                "value": "Allowed",
                                            }
                                        ],
                                        "optionKeys": ["new"],
                                    }
                                ],
                            },
                        },
                    },
                },
                {
                    "formatVersion": 2,
                    "key": PRIVATE,
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text", "required": True}},
                },
            ]
        )
        bundle["translations"] = {
            "ru": {
                "common": {},
                "entities": {
                    ARCHIVED: {
                        "singular": "Archived label",
                        "fields": {"name": "Name", "plan": "Plan"},
                    },
                    PRIVATE: {"singular": "Private label", "fields": {"name": "Name"}},
                    BUSINESS: {
                        "singular": "Business label",
                        "fields": {"name": "Name", "secret": "Private field"},
                    },
                },
            }
        }
        published = await publication(client, bundle, case.admin_headers)
        assert published.status_code == HTTPStatus.OK, published.text
        await permission_rules(
            harness,
            case,
            Permission(BUSINESS, "read", "all"),
            Permission(BUSINESS, "read", "denied", "secret"),
            Permission(ARCHIVED, "read", "all"),
        )
        await assign_test_role(harness, case)
        await assert_catalogues(client, case, present=True)
        for operation, present in (("archive", False), ("restore", True)):
            changed = await lifecycle(
                client,
                case.admin_headers,
                "object",
                ARCHIVED,
                operation,
                object_key=ARCHIVED,
            )
            assert changed.status_code == HTTPStatus.OK, changed.text
            await assert_catalogues(client, case, present=present)

    run_http_scenario(scenario)
