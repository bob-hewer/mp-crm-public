"""Desired relation membership is authorized before server count/order/paging."""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, datetime
from http import HTTPStatus
from typing import TYPE_CHECKING
from unittest.mock import patch

import httpx
import pytest
from sqlalchemy import update

from mp_crm.api.auth_headers import MAX_AUTH_BODY_BYTES
from mp_crm.bootstrap import create_app
from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.errors import AccessDeniedError, PolicyConflictError
from mp_crm.core.access.models import Permission, RecordQuery
from mp_crm.core.access.relation_request import RelationAddress, RelationReadSelection
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.records.errors import (
    ModelVersionConflictError,
    ValueValidationError,
    VersionConflictError,
)
from mp_crm.records.reader import RecordReader
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_auth_postgres import ORIGIN, login_client
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_relation_collection_scaling_postgres import ANCHOR, FIELDS, TARGET, seed
from tests.test_relation_editing_postgres import decision_for
from tests.test_relation_previews_batch_postgres import (
    documents,
    grant,
    reference,
    seed_edges,
)

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.access.decision import RecordDecision
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
MEMBERS = 1000
MATCHED = 2


def selection(decision: RecordDecision, ids: tuple[UUID, ...]) -> RelationReadSelection:
    return RelationReadSelection(
        ids, 1, decision.model_revision, decision.policy.revision
    )


def test_thousand_desired_members_use_compact_http_transport() -> None:  # noqa: PLR0915 - single HTTP transport scenario
    async def scenario(harness: IdentityHarness) -> None:  # noqa: PLR0915 - boundary cases share one runtime
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, MEMBERS, owner=admin.id)
        extra = await (await harness.container.get(RecordWriter)).create(
            TARGET, {"name": f"{TARGET} extra"}
        )
        ids = [str(item) for item in (*fixture.targets[1:], extra.id)]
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
            metadata = (await client.get(f"/api/metadata/objects/{ANCHOR}")).json()
            proof = {
                "expectedVersion": 1,
                "modelRevision": metadata["modelRevision"],
                "policyRevision": metadata["policyRevision"],
            }
            address = {
                "anchor": {"objectKey": ANCHOR, "recordId": str(fixture.anchors[0])},
                "relatedObject": TARGET,
            }
            query = {
                "search": TARGET,
                "sortField": "name",
                "sortDirection": "desc",
                "limit": 1,
                "offset": 0,
            }
            saved_body = {**address, "query": query, "selectedIds": ids, "proof": proof}
            draft_body = {
                "objectKey": ANCHOR,
                "fieldKey": FIELDS[0],
                "relatedObject": TARGET,
                "query": query,
                "selectedIds": ids,
                "modelRevision": proof["modelRevision"],
                "policyRevision": proof["policyRevision"],
            }
            base = f"/api/relations/{ANCHOR}/{FIELDS[0]}"
            for path, body in (
                (f"{base}/query", saved_body),
                ("/api/relations/draft-query", draft_body),
            ):
                request = client.build_request("POST", path, headers=headers, json=body)
                assert len(request.content) < MAX_AUTH_BODY_BYTES
                response = await client.send(request)
                assert response.status_code == HTTPStatus.OK, response.text
                assert response.json()["total"] == MEMBERS
                assert response.json()["items"][0]["id"] == str(extra.id)
                assert response.json()["items"][0]["values"] == {}
                empty = await client.post(
                    path, headers=headers, json={**body, "selectedIds": []}
                )
                assert empty.status_code == HTTPStatus.OK, empty.text
                assert empty.json()["total"] == 0
            # Candidates also exclude a full thousand-member draft before paging.
            for path, body in (
                (f"{base}/candidates", {**address, "selectedIds": ids}),
                (
                    "/api/relations/draft-candidates",
                    {
                        "objectKey": ANCHOR,
                        "fieldKey": FIELDS[0],
                        "relatedObject": TARGET,
                        "selectedIds": ids,
                    },
                ),
            ):
                response = await client.post(path, headers=headers, json=body)
                assert response.status_code == HTTPStatus.OK, response.text
                expected = 0 if path.endswith(f"{FIELDS[0]}/candidates") else 1
                assert response.json()["total"] == expected
                ambiguous = await client.post(
                    path, headers=headers, json={**body, "selected": []}
                )
                assert ambiguous.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
                assert ambiguous.json()["error"]["code"] == "VALIDATION_FAILED"
            oversized = {
                **address,
                "selected": [{"objectKey": TARGET, "recordId": item} for item in ids],
            }
            request = client.build_request(
                "POST", f"{base}/candidates", headers=headers, json=oversized
            )
            assert len(request.content) > MAX_AUTH_BODY_BYTES
            denied = await client.send(request)
            assert denied.status_code == HTTPStatus.REQUEST_ENTITY_TOO_LARGE
            # Missing/mismatched proof remains typed at the actual HTTP boundary.
            invalid = [
                {**saved_body, "proof": None},
                {**saved_body, "recordIds": []},
                {**saved_body, "selectedIds": ["malformed"]},
            ]
            for body in invalid:
                response = await client.post(
                    f"{base}/query", headers=headers, json=body
                )
                assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY, (
                    response.text
                )
            for key in ("modelRevision", "policyRevision"):
                body = {
                    item: value for item, value in draft_body.items() if item != key
                }
                response = await client.post(
                    "/api/relations/draft-query", headers=headers, json=body
                )
                assert response.status_code == HTTPStatus.UNPROCESSABLE_ENTITY
            for key, invalid, code in (
                ("modelRevision", "0" * 64, "MODEL_VERSION_CONFLICT"),
                (
                    "policyRevision",
                    proof["policyRevision"] + 1,
                    "POLICY_VERSION_CONFLICT",
                ),
                ("expectedVersion", 2, "CONFLICT"),
            ):
                response = await client.post(
                    f"{base}/query",
                    headers=headers,
                    json={**saved_body, "proof": {**proof, key: invalid}},
                )
                assert response.status_code == HTTPStatus.CONFLICT, response.text
                assert response.json()["error"]["code"] == code
                if key != "expectedVersion":
                    response = await client.post(
                        "/api/relations/draft-query",
                        headers=headers,
                        json={**draft_body, key: invalid},
                    )
                    assert response.status_code == HTTPStatus.CONFLICT, response.text
                    assert response.json()["error"]["code"] == code

    run_identity_scenario(scenario, timeout=90)


def test_desired_membership_keeps_saved_references_but_not_unrelated_hidden_ids() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, documents())
        member = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="draft-reader@example.com",
            display_name="Draft reader",
            password=password_value(),
        )
        await grant(
            harness,
            admin.id,
            member.id,
            (
                Permission("BatchAnchor", "read", "all"),
                Permission("BatchAnchor", "create", "all"),
                Permission("BatchTarget", "read", "own"),
            ),
        )
        writer = await harness.container.get(RecordWriter)
        anchor = await writer.create("BatchAnchor", {"name": "Source"})
        linked = await writer.create("BatchTarget", {"name": "Linked restricted"})
        hidden = await writer.create("BatchTarget", {"name": "Unrelated restricted"})
        added = await writer.create("BatchTarget", {"name": "Readable draft"})
        await seed_edges(
            harness,
            "BatchTarget",
            "owner",
            ((reference(added), RecordReference("User", member.id)),),
        )
        await seed_edges(
            harness, "BatchAnchor", "targets", ((reference(anchor), reference(linked)),)
        )
        decision = await decision_for(harness, member.id, "BatchAnchor")
        proof = selection(decision, (linked.id, hidden.id, added.id, added.id))
        relations = await harness.container.get(AuthorizedRelations)
        address = RelationAddress("BatchAnchor", "targets", reference(anchor))
        calculations = await harness.container.get(ICalculationRuntime)
        reader = await harness.container.get(RecordReader)
        with (
            patch.object(
                calculations,
                "read",
                side_effect=AssertionError("No virtual calculations"),
            ),
            patch.object(reader, "get", wraps=reader.get) as gets,
        ):
            page = await relations.page(
                member.id, address, RecordQuery(limit=1, offset=1), selection=proof
            )
        assert page.total == MATCHED
        assert page.items[0].id == added.id
        assert page.items[0].reference_label == "Readable draft"
        assert all(
            not call.kwargs["projection"].field_ids for call in gets.call_args_list
        )
        all_rows = await relations.page(
            member.id, address, RecordQuery(), selection=proof
        )
        assert {row.id for row in all_rows.items} == {linked.id, added.id}
        restricted = next(row for row in all_rows.items if row.id == linked.id)
        assert restricted.reference_label == "Linked restricted"
        assert restricted.reference_readable is False
        assert all(row.values == {} for row in all_rows.items)
        for query in (RecordQuery(search="restricted"), RecordQuery(sort_field="name")):
            with pytest.raises(AccessDeniedError):
                await relations.page(member.id, address, query, selection=proof)
        draft = await relations.draft_page(
            member.id,
            "BatchAnchor",
            "targets",
            "BatchTarget",
            RecordQuery(search="Readable"),
            proof.record_ids,
            model_revision=decision.model_revision,
            policy_revision=decision.policy.revision,
        )
        assert draft.total == 1
        assert draft.items[0].id == added.id
        assert draft.items[0].reference_label == "Readable draft"

    run_identity_scenario(scenario, timeout=60)


def test_selected_reads_validate_target_types_cardinality_and_inverse_membership() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, documents())
        writer = await harness.container.get(RecordWriter)
        first = await writer.create("BatchAnchor", {"name": "First"})
        second = await writer.create("BatchAnchor", {"name": "Second"})
        target = await writer.create("BatchTarget", {"name": "Target"})
        other = await writer.create("BatchOther", {"name": "Other type"})
        await seed_edges(
            harness, "BatchAnchor", "parent", ((reference(first), reference(target)),)
        )
        await seed_edges(
            harness, "BatchAnchor", "targets", ((reference(first), reference(target)),)
        )
        relations = await harness.container.get(AuthorizedRelations)
        decision = await decision_for(harness, admin.id, "BatchAnchor")
        proof = selection(decision, (target.id, other.id))
        parent = RelationAddress("BatchAnchor", "parent", reference(first))
        with pytest.raises(ValueValidationError, match="at most one"):
            await relations.page(
                admin.id,
                parent,
                RecordQuery(),
                related_object="BatchTarget",
                selection=proof,
            )
        # The UUID is interpreted only within the validated requested target type.
        foreign = await relations.page(
            admin.id,
            parent,
            RecordQuery(),
            related_object="BatchTarget",
            selection=replace(proof, record_ids=(other.id,)),
        )
        assert foreign.total == 0
        reverse = RelationAddress(
            "BatchAnchor", "parent", reference(target), reverse=True
        )
        reverse_proof = selection(
            await decision_for(harness, admin.id, "BatchTarget"), (first.id, second.id)
        )
        page = await relations.page(
            admin.id,
            reverse,
            RecordQuery(sort_field="name"),
            related_object="BatchAnchor",
            selection=reverse_proof,
        )
        assert page.total == MATCHED
        assert [row.id for row in page.items] == [first.id, second.id]
        with pytest.raises(ValueValidationError, match="incompatible target"):
            await relations.page(
                admin.id,
                reverse,
                RecordQuery(),
                related_object="BatchOther",
                selection=reverse_proof,
            )
        candidates = await relations.candidates(
            admin.id,
            RelationAddress("BatchAnchor", "targets", reference(target), reverse=True),
            RecordQuery(),
            related_object="BatchAnchor",
            selected_ids=(second.id,),
        )
        assert candidates.total == 0
        draft = await relations.draft_candidates(
            admin.id,
            "BatchAnchor",
            "parent",
            "BatchTarget",
            RecordQuery(),
            selected_ids=(other.id,),
        )
        assert draft.total == 1
        assert draft.items[0].id == target.id

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize(
    "denial", ["field_read", "field_create", "target_read", "target_title"]
)
def test_draft_selection_does_not_bypass_field_or_target_permissions(
    denial: str,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, documents())
        member = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="denied-draft@example.com",
            display_name="Draft reader",
            password=password_value(),
        )
        permissions = [
            Permission("BatchAnchor", "read", "all"),
            Permission("BatchAnchor", "create", "all"),
        ]
        if denial != "target_read":
            permissions.append(Permission("BatchTarget", "read", "all"))
        if denial.startswith("field_"):
            permissions.append(
                Permission(
                    "BatchAnchor",
                    "read" if denial == "field_read" else "update",
                    "denied",
                    "targets",
                )
            )
        if denial == "target_title":
            permissions.append(Permission("BatchTarget", "read", "denied", "name"))
        await grant(harness, admin.id, member.id, tuple(permissions))
        target = await (await harness.container.get(RecordWriter)).create(
            "BatchTarget", {"name": "Confidential title"}
        )
        decision = await decision_for(harness, member.id, "BatchAnchor")
        relations = await harness.container.get(AuthorizedRelations)
        query = relations.draft_page(
            member.id,
            "BatchAnchor",
            "targets",
            "BatchTarget",
            RecordQuery(),
            (target.id,),
            model_revision=decision.model_revision,
            policy_revision=decision.policy.revision,
        )
        if denial == "target_title":
            page = await query
            assert page.total == 1
            assert page.items[0].reference_label == str(target.id)
            assert page.items[0].values == {}
        else:
            with pytest.raises(AccessDeniedError):
                await query

    run_identity_scenario(scenario, timeout=60)


def test_selected_search_fences_versions_and_does_not_add_late_restored_edges() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 3, owner=admin.id)
        decision = await decision_for(harness, admin.id)
        proof = selection(decision, fixture.targets[1:])
        relations = await harness.container.get(AuthorizedRelations)
        address = RelationAddress(
            ANCHOR,
            FIELDS[0],
            reference(
                await (await harness.container.get(RecordReader)).get(
                    ANCHOR, fixture.anchors[0]
                )
            ),
        )
        for invalid, error in (
            (replace(proof, expected_version=2), VersionConflictError),
            (replace(proof, model_revision="0" * 64), ModelVersionConflictError),
            (
                replace(proof, policy_revision=proof.policy_revision + 1),
                PolicyConflictError,
            ),
        ):
            with pytest.raises(error):
                await relations.page(
                    admin.id, address, RecordQuery(search=TARGET), selection=invalid
                )
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id == fixture.targets[0])
                .values(deleted_at=datetime.now(UTC), version=2)
            )
        await (await harness.container.get(RecordWriter)).restore(
            TARGET, fixture.targets[0], 2, actor_id=admin.id
        )
        page = await relations.page(
            admin.id, address, RecordQuery(search=TARGET), selection=proof
        )
        assert page.total == MATCHED
        assert {row.id for row in page.items} == set(fixture.targets[1:])
        reader = await harness.container.get(RecordReader)
        original = reader.page

        async def concurrent_change(*args: object, **kwargs: object) -> object:
            result = await original(*args, **kwargs)  # type: ignore[arg-type]
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    update(identity_table)
                    .where(identity_table.c.id == fixture.anchors[0])
                    .values(version=2)
                )
            return result

        with (
            patch.object(reader, "page", side_effect=concurrent_change),
            pytest.raises(VersionConflictError),
        ):
            await relations.page(
                admin.id, address, RecordQuery(search=TARGET), selection=proof
            )

    run_identity_scenario(scenario, timeout=60)
