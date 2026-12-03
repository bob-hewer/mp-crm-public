"""Complete editing identities, fresh versions and concurrent relation changes."""

from __future__ import annotations

import asyncio
import json
from time import perf_counter
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import pytest

from mp_crm.bootstrap.container import create_container
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.record_requests import RecordPatch
from mp_crm.core.access.relation_request import RelationAddress, RelationRequest
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.records.errors import VersionConflictError
from mp_crm.records.field_editing import FieldAddress
from mp_crm.records.repository import RecordRepository
from mp_crm.records.writer import RecordWriter
from mp_crm.relations.models import RecordReference
from tests.test_auth_postgres import login_client, run_http_scenario
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_relation_collection_scaling_postgres import (
    ANCHOR,
    FIELDS,
    TARGET,
    seed,
)
from tests.test_relation_previews_batch_postgres import documents, grant

if TYPE_CHECKING:
    import httpx

    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


@pytest.mark.parametrize("count", [49, 50, 51, 1000])
def test_complete_restricted_baseline_and_reconnect_after_concurrent_change(
    count: int,
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        member = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="baseline@example.com",
            display_name="Reader",
            password=password_value(),
        )
        fixture = await seed(harness, 1, 1, count, owner=member.id)
        await grant(harness, admin.id, member.id, (Permission(ANCHOR, "read", "own"),))
        editing = await harness.container.get(FieldEditing)
        address = FieldAddress(ANCHOR, fixture.anchors[0], FIELDS[0])
        queries = await harness.container.get(AuthorizedRecordQueries)
        repository = await harness.container.get(RecordRepository)
        with (
            patch.object(
                queries, "related_labels", side_effect=AssertionError("No labels")
            ),
            patch.object(
                repository, "identities", wraps=repository.identities
            ) as identities,
        ):
            before = await editing.snapshot(member.id, address)
            assert before["value"] == [str(target) for target in fixture.targets]
            assert identities.call_count == 1
        record = cast("dict[str, object]", before["record"])
        assert record["version"] == 1
        model = str(record["modelRevision"])
        relation = await harness.container.get(AuthorizedRelations)
        endpoint = RelationAddress(
            ANCHOR, FIELDS[0], RecordReference(ANCHOR, fixture.anchors[0])
        )
        outcomes = await asyncio.gather(
            *(
                relation.mutate(
                    admin.id,
                    RelationRequest(
                        endpoint, 1, model, "unlink", RecordReference(TARGET, target)
                    ),
                )
                for target in fixture.targets[:2]
            ),
            return_exceptions=True,
        )
        assert sum(isinstance(result, VersionConflictError) for result in outcomes) == 1
        assert sum(not isinstance(result, BaseException) for result in outcomes) == 1
        # New application container models a reconnect without process-local data.
        reconnected = create_container(harness.settings)
        try:
            fresh = await (await reconnected.get(FieldEditing)).snapshot(
                member.id, address
            )
        finally:
            await reconnected.close()
        value = cast("list[str]", fresh["value"])
        assert len(value) == count - 1
        assert set(value) < {str(target) for target in fixture.targets}
        updated = cast("dict[str, object]", fresh["record"])
        next_version = int(str(record["version"])) + 1
        assert updated["version"] == next_version
        commands = await harness.container.get(AuthorizedRecordCommands)
        await commands.update(
            admin.id,
            ANCHOR,
            fixture.anchors[0],
            RecordPatch(next_version, model, {FIELDS[0]: []}),
        )
        cleared = await editing.snapshot(member.id, address)
        assert cleared["value"] == []
        assert (
            cast("dict[str, object]", cleared["record"])["version"] == next_version + 1
        )

    run_identity_scenario(scenario, timeout=60)


def test_ten_polymorphic_types_share_bounded_root_hydration() -> None:
    async def scenario(client: httpx.AsyncClient, harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        sources = documents()
        target_keys = ["BatchTarget", "BatchOther"] + [
            f"PolyType{index}" for index in range(8)
        ]
        for key in target_keys[2:]:
            sources.append(
                {
                    "formatVersion": 2,
                    "key": key,
                    "titleField": "name",
                    "fields": {"name": {"type": "short_text"}},
                }
            )
        relation_specs = cast("dict[str, dict[str, object]]", sources[0]["relations"])
        relation_specs["parent"]["allowedTargets"] = target_keys
        await apply_test_definitions(harness, sources)
        writer = await harness.container.get(RecordWriter)
        queries = await harness.container.get(AuthorizedRecordQueries)
        relations = await harness.container.get(AuthorizedRelations)
        expected: dict[str, str] = {}
        for key in target_keys:
            target = await writer.create(key, {"name": "Полиморфная цель"})
            anchor = await writer.create("BatchAnchor", {"name": key})
            current = await queries.get(admin.id, "BatchAnchor", anchor.id)
            await relations.mutate(
                admin.id,
                RelationRequest(
                    RelationAddress(
                        "BatchAnchor",
                        "parent",
                        RecordReference("BatchAnchor", anchor.id),
                    ),
                    anchor.version,
                    current.model_revision,
                    "set",
                    RecordReference(key, target.id),
                ),
            )
            expected[str(anchor.id)] = key
        csrf, _ = await login_client(client)

        async def read() -> httpx.Response:
            return await client.post(
                "/api/views/BatchAnchor/table/query",
                headers={"X-CSRF-Token": csrf},
                json={
                    "limit": 50,
                    "hydrateRelations": {"fields": ["parent"], "limit": 2},
                },
            )

        started = perf_counter()
        response = await read()
        elapsed = (perf_counter() - started) * 1000
        assert response.is_success, response.text
        payload = cast("dict[str, object]", response.json())
        assert payload["total"] == len(target_keys)
        for row in cast("list[dict[str, object]]", payload["items"]):
            previews = cast("dict[str, dict[str, object]]", row["relationPreviews"])
            page = previews["parent"]
            assert page["total"] == 1
            assert page["complete"] is True
            [target] = cast("list[dict[str, object]]", page["items"])
            assert target["objectKey"] == expected[str(row["id"])]
        print(  # noqa: T201 - sanitized ASGI fixture evidence
            json.dumps(
                {
                    "case": "polymorphic_types",
                    "types": len(target_keys),
                    "roots": len(expected),
                    "returnedDTOs": len(expected),
                    "responseBytes": len(response.content),
                    "operationWallMs": round(elapsed, 3),
                    "scope": (
                        "In-process ASGI; SQL counts are measured "
                        "in shared-target cases"
                    ),
                }
            )
        )

    run_http_scenario(scenario, timeout=60)
