"""Business values remain authoritative across reused metadata and ACL owners."""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from mp_crm.core.access.record_queries import AuthorizedRecordQueries
from mp_crm.core.access.relation_request import RelationAddress
from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.records.reader import RecordReader
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import run_identity_scenario
from tests.test_record_trash_postgres import (
    OLD_ARCHIVE_DATE,
    cleanup_trash,
    set_trash_date,
)
from tests.test_relation_previews_batch_postgres import documents, reference, seed_edges

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.records.models import RecordResult
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


class ExpectedRollbackError(RuntimeError):
    """Fail after reading the uncommitted target through both consumer paths."""


async def prepare(
    harness: IdentityHarness,
) -> tuple[UUID, RecordResult, RecordResult]:
    admin = await harness.bootstrap()
    await apply_test_definitions(harness, documents())
    writer = await harness.container.get(RecordWriter)
    anchor = await writer.create("BatchAnchor", {"name": "Anchor"})
    target = await writer.create("BatchTarget", {"name": "Original"})
    await seed_edges(
        harness, "BatchAnchor", "targets", ((reference(anchor), reference(target)),)
    )
    return admin.id, anchor, target


async def assert_labels_and_preview(
    harness: IdentityHarness,
    actor: UUID,
    anchor: RecordResult,
    target: RecordResult,
    expected_label: str | None,
) -> None:
    queries = await harness.container.get(AuthorizedRecordQueries)
    labels = await queries.labels(actor, "BatchTarget", record_ids=(target.id,))
    expected = (
        []
        if expected_label is None
        else [{"id": str(target.id), "label": expected_label}]
    )
    assert labels["items"] == expected
    assert labels["total"] == len(expected)
    relations = await harness.container.get(AuthorizedRelations)
    pages = await relations.previews(
        actor,
        (RelationAddress("BatchAnchor", "targets", reference(anchor)),),
        "BatchTarget",
    )
    page = pages[anchor.id]
    assert page.total == len(expected)
    assert [(row.id, row.values["name"]) for row in page.items] == (
        [] if expected_label is None else [(target.id, expected_label)]
    )
    reader = await harness.container.get(RecordReader)
    current_anchor = await reader.get("BatchAnchor", anchor.id)
    assert current_anchor.version == anchor.version


def test_target_lifecycle_and_relation_cleanup_keep_labels_and_previews_fresh() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, anchor, target = await prepare(harness)
        writer = await harness.container.get(RecordWriter)
        await assert_labels_and_preview(harness, actor, anchor, target, "Original")
        renamed = await writer.update(
            "BatchTarget", target.id, target.version, {"name": "Renamed"}
        )
        await assert_labels_and_preview(harness, actor, anchor, renamed, "Renamed")
        archived = await writer.archive("BatchTarget", renamed.id, renamed.version)
        await assert_labels_and_preview(harness, actor, anchor, archived, None)
        restored = await writer.restore("BatchTarget", archived.id, archived.version)
        await assert_labels_and_preview(harness, actor, anchor, restored, "Renamed")
        await writer.delete(
            "BatchTarget", restored.id, restored.version, actor_id=actor
        )
        reader = await harness.container.get(RecordReader)
        cleaned_anchor = await reader.get("BatchAnchor", anchor.id)
        # Trash retains relation edges, so the anchor version is not changed by
        # hidden membership. The target lifecycle invalidates cached previews.
        assert cleaned_anchor.version == anchor.version
        await assert_labels_and_preview(harness, actor, cleaned_anchor, restored, None)
        await set_trash_date(harness, restored.id, OLD_ARCHIVE_DATE)
        await cleanup_trash(harness)
        purged_anchor = await reader.get("BatchAnchor", anchor.id)
        assert purged_anchor.version == cleaned_anchor.version + 1
        assert purged_anchor.updated_by == SYSTEM_USER_ID
        assert purged_anchor.created_at == anchor.created_at

    run_identity_scenario(scenario)


def test_rolled_back_target_values_do_not_survive_in_labels_or_previews() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, anchor, target = await prepare(harness)
        uow = await harness.container.get(IUnitOfWork)
        writer = await harness.container.get(RecordWriter)
        await assert_labels_and_preview(harness, actor, anchor, target, "Original")

        async def rollback() -> None:
            changed = await writer.update(
                "BatchTarget", target.id, target.version, {"name": "Uncommitted"}
            )
            await assert_labels_and_preview(
                harness, actor, anchor, changed, "Uncommitted"
            )
            raise ExpectedRollbackError

        with pytest.raises(ExpectedRollbackError):
            await uow.execute(rollback)
        await assert_labels_and_preview(harness, actor, anchor, target, "Original")
        reader = await harness.container.get(RecordReader)
        assert (await reader.get("BatchTarget", target.id)).version == target.version

    run_identity_scenario(scenario)
