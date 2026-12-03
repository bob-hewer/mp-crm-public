"""Bounded labels intersect authorized saved edges before counting or paging."""

from __future__ import annotations

from http import HTTPStatus
from typing import TYPE_CHECKING
from unittest.mock import patch

import httpx
import pytest

from mp_crm.bootstrap import create_app
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.errors import AccessDeniedError
from mp_crm.core.access.models import Permission, RecordQuery
from mp_crm.core.access.relation_request import RelationAddress
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from tests.test_auth_postgres import ORIGIN, login_client
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_relation_collection_scaling_postgres import ANCHOR, FIELDS, TARGET, seed
from tests.test_relation_previews_batch_postgres import (
    documents,
    grant,
    reference,
    seed_edges,
)

if TYPE_CHECKING:
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
MATCHED = 2


@pytest.mark.parametrize("unrestricted", [False, True])
def test_selected_labels_only_project_saved_members_before_pagination(
    *,
    unrestricted: bool,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, documents())
        member = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="label-reader@example.com",
            display_name="Label reader",
            password=password_value(),
        )
        await grant(
            harness,
            admin.id,
            member.id,
            (
                Permission("BatchAnchor", "read", "all"),
                Permission("BatchTarget", "read", "all" if unrestricted else "own"),
            ),
        )
        writer = await harness.container.get(RecordWriter)
        anchor = await writer.create("BatchAnchor", {"name": "Source"})
        targets = [
            await writer.create("BatchTarget", {"name": name, "secret": "Private"})
            for name in ("First linked", "Second linked", "Unrelated hidden")
        ]
        await seed_edges(
            harness,
            "BatchAnchor",
            "targets",
            tuple((reference(anchor), reference(target)) for target in targets[:2]),
        )
        relations = await harness.container.get(AuthorizedRelations)
        address = RelationAddress("BatchAnchor", "targets", reference(anchor))
        reader = await harness.container.get(RecordReader)
        calculations = await harness.container.get(ICalculationRuntime)
        selected = (*(target.id for target in targets), targets[0].id)
        with (
            patch.object(reader, "get", side_effect=AssertionError("No full anchor")),
            patch.object(reader, "page", wraps=reader.page) as pages,
            patch.object(reader, "list", wraps=reader.list) as lists,
            patch.object(
                calculations, "read", side_effect=AssertionError("No virtual reads")
            ),
        ):
            page = await relations.page(
                member.id,
                address,
                RecordQuery(limit=1, offset=1),
                record_ids=selected,
            )
            empty = await relations.page(
                member.id, address, RecordQuery(), record_ids=()
            )
        assert page.total == MATCHED
        assert len(page.items) == 1
        row = page.items[0]
        assert row.id in {target.id for target in targets[:2]}
        assert row.reference_label in {"First linked", "Second linked"}
        assert row.reference_readable is unrestricted
        assert row.values == {}
        assert empty.total == 0
        assert empty.items == ()
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            definition = await registry.get(connection, "BatchTarget")
        projections = [call.args[3] for call in pages.call_args_list] + [
            call.kwargs["projection"]
            for call in lists.call_args_list
            if call.args[0] == "BatchTarget"
        ]
        assert projections
        assert all(
            projection.field_ids == frozenset({definition.field("name").id})
            for projection in projections
        )
        default = await relations.page(member.id, address, RecordQuery())
        assert default.total == MATCHED
        assert {row.id for row in default.items} == {row.id for row in targets[:2]}
        if unrestricted:
            searched = await relations.page(
                member.id,
                address,
                RecordQuery(search="Second"),
                record_ids=selected,
            )
            assert searched.total == 1
            assert searched.items[0].id == targets[1].id
        else:
            for query in (
                RecordQuery(search="Second"),
                RecordQuery(sort_field="name"),
                RecordQuery(filters={"name": "Second linked"}),
            ):
                with pytest.raises(AccessDeniedError):
                    await relations.page(member.id, address, query, record_ids=selected)

    run_identity_scenario(scenario, timeout=60)


def test_selected_label_http_contract_is_bounded_and_query_only() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 51, owner=admin.id)
        await harness.install_runtime()
        app = create_app(harness.settings)
        async with (
            app.router.lifespan_context(app),
            httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers={"Origin": ORIGIN},
                trust_env=False,
            ) as client,
        ):
            csrf, _ = await login_client(client)
            headers = {"X-CSRF-Token": csrf}
            body = {
                "anchor": {
                    "objectKey": ANCHOR,
                    "recordId": str(fixture.anchors[0]),
                },
                "relatedObject": TARGET,
                "query": {"limit": 1, "offset": 1},
            }
            path = f"/api/relations/{ANCHOR}/{FIELDS[0]}/query"
            ids = [str(target) for target in fixture.targets[:2]]
            selected = await client.post(
                path, headers=headers, json={**body, "recordIds": [*ids, ids[0]]}
            )
            assert selected.status_code == HTTPStatus.OK, selected.text
            assert selected.json()["total"] == MATCHED
            assert len(selected.json()["items"]) == 1
            assert selected.json()["items"][0]["id"] in ids
            nullable: tuple[tuple[list[str] | None, int], ...] = (
                (None, len(fixture.targets)),
                ([], 0),
            )
            for value, total in nullable:
                response = await client.post(
                    path, headers=headers, json={**body, "recordIds": value}
                )
                assert response.status_code == HTTPStatus.OK, response.text
                assert response.json()["total"] == total
            for value in ([ids[0]] * 101, ["malformed"]):
                response = await client.post(
                    path, headers=headers, json={**body, "recordIds": value}
                )
                assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
                assert response.json()["error"]["code"] == "VALIDATION_FAILED"
            candidates = await client.post(
                path.removesuffix("query") + "candidates",
                headers=headers,
                json={**body, "recordIds": ids},
            )
            assert candidates.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
            assert candidates.json()["error"]["code"] == "VALIDATION_FAILED"

    run_identity_scenario(scenario, timeout=60)
