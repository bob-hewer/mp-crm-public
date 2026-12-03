"""The first object descriptor carries the same authorized detail layout."""

from __future__ import annotations

import os
from http import HTTPStatus
from typing import TYPE_CHECKING, cast
from unittest.mock import patch
from uuid import uuid4

import pytest

from mp_crm.cache.redis_backend import RedisCacheBackend
from mp_crm.core.access.metadata_queries import AuthorizedMetadata
from mp_crm.core.cache.publication import PublicationStore
from mp_crm.core.cache.shared import SharedCache
from mp_crm.core.config import Settings
from mp_crm.orm.presentation.layout_repository import LayoutRepository
from mp_crm.orm.presentation.publication_runtime import PresentationPublicationRuntime
from mp_crm.presentation.i_layout_repository import ILayoutRepository
from mp_crm.presentation.layout_queries import LayoutQueries
from mp_crm.records.registry import Registry
from tests.presentation_support import ENTITY, apply, document, grant, setup
from tests.test_auth_postgres import run_http_scenario
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
_REDIS_URL = os.environ.get("MP_CRM_TEST_REDIS_URL")


def test_object_metadata_embeds_exact_custom_main_layout_without_catalogue_cost() -> (
    None
):
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        case = await setup(client, harness)
        source = document()
        fields = cast("dict[str, object]", source["fields"])
        fields["recordImage"] = {"type": "image", "config": {"mode": "cover"}}
        authored: dict[str, object] = {
            "formatVersion": 4,
            "entity": ENTITY,
            "kind": "detail",
            "left": ["name", "status", "secret", "recordImage", "amount"],
            "startTab": "notes",
            "tabs": [{"id": "notes", "widgets": []}],
        }
        await apply(harness, source, (authored,))
        await grant(harness, case, denied=("secret",))
        response = await client.get(
            f"/api/metadata/objects/{ENTITY}", headers=case.member_headers
        )
        assert response.status_code == HTTPStatus.OK, response.text
        metadata = response.json()
        layout = metadata["detailLayout"]
        standalone = await client.get(
            f"/api/layouts/{ENTITY}/detail", headers=case.member_headers
        )
        assert standalone.status_code == HTTPStatus.OK, standalone.text
        assert layout == standalone.json()
        assert [item["field"] for item in layout["main"]["children"]] == [
            "name",
            "status",
            "recordImage",
            "amount",
        ]
        assert layout["startTab"] == "notes"
        assert layout["revision"]
        assert "secret" not in str(layout)
        assert (
            next(
                field for field in metadata["fields"] if field["key"] == "recordImage"
            )["config"]["mode"]
            == "cover"
        )
        catalogue = await client.get(
            "/api/metadata/objects", headers=case.member_headers
        )
        assert catalogue.status_code == HTTPStatus.OK, catalogue.text
        assert all("detailLayout" not in item for item in catalogue.json()["objects"])
        await grant(harness, case, denied=("recordImage", "secret"))
        revoked = await client.get(
            f"/api/metadata/objects/{ENTITY}", headers=case.member_headers
        )
        assert revoked.status_code == HTTPStatus.OK, revoked.text
        assert [
            item["field"] for item in revoked.json()["detailLayout"]["main"]["children"]
        ] == ["name", "status", "amount"]
        assert revoked.json()["detailLayout"]["revision"] != layout["revision"]

    run_http_scenario(scenario)


def test_embedded_layout_reuses_prepared_publication_without_catalogue_reads() -> None:
    url = _REDIS_URL
    if not url:
        pytest.skip("Set disposable Redis URL")

    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply(harness)
        queries = await harness.container.get(LayoutQueries)
        expected = await queries.get(admin.id, ENTITY, "detail")
        registry = await harness.container.get(Registry)
        backend = RedisCacheBackend(Settings.model_validate({"cache_redis_url": url}))
        namespace = "metadata-detail-" + uuid4().hex
        owner = PresentationPublicationRuntime(
            harness.database.engine,
            registry,
            SharedCache(backend, namespace, 1),
            PublicationStore(backend, namespace, 1),
        )
        repository = await harness.container.get(ILayoutRepository)
        assert isinstance(repository, LayoutRepository)
        try:
            # Prepare through the real publisher without starting its renewal worker.
            await owner.refresh()
            repository.configure_publication(owner)
            metadata = await harness.container.get(AuthorizedMetadata)
            with (
                patch.object(
                    repository, "get", side_effect=AssertionError("layout SQL")
                ),
                patch.object(
                    repository, "prepared", wraps=repository.prepared
                ) as prepared,
                patch(
                    "mp_crm.presentation.layout_queries.parse_layout",
                    side_effect=AssertionError("compile"),
                ),
                patch(
                    "mp_crm.presentation.layout_queries.default_layout",
                    side_effect=AssertionError("default compile"),
                ),
                patch(
                    "mp_crm.presentation.layout_queries.migrate_record_layout",
                    side_effect=AssertionError("migration"),
                ),
            ):
                assert "detailLayout" not in await metadata.get(admin.id, ENTITY)
                prepared.assert_not_called()
                descriptor = await metadata.get(
                    admin.id, ENTITY, include_detail_layout=True
                )
                prepared.assert_awaited_once()
            assert descriptor["detailLayout"] == expected
        finally:
            await owner.close()
            await backend.close()

    run_identity_scenario(scenario)
