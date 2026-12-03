"""Complete relation editing, explicit deltas and hidden-edge preservation."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import pytest
from sqlalchemy import update

from mp_crm.calculations.i_runtime import ICalculationRuntime
from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.errors import PolicyConflictError
from mp_crm.core.access.field_editing import FieldEditing
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate, RecordPatch
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.orm.relations.repository import RelationRepository
from mp_crm.records.errors import (
    ModelVersionConflictError,
    ValueValidationError,
    VersionConflictError,
)
from mp_crm.records.field_editing import FieldAddress
from mp_crm.records.reader import RecordReader
from mp_crm.records.repository import RecordRepository
from mp_crm.records.storage import identity_table
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_identity_postgres import password_value, run_identity_scenario
from tests.test_pipeline_effects_postgres import configured, relation_value
from tests.test_pipelines_postgres import OBJECT, revision
from tests.test_relation_collection_scaling_postgres import ANCHOR, FIELDS, TARGET, seed
from tests.test_relation_collection_scaling_postgres import (
    documents as scaling_documents,
)
from tests.test_relation_previews_batch_postgres import documents as inverse_documents
from tests.test_relation_previews_batch_postgres import grant

if TYPE_CHECKING:
    from uuid import UUID

    from mp_crm.core.access.decision import RecordDecision
    from mp_crm.relations.models import RecordReference, RelationEndpoint
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
UPDATED_VERSION = 2
PAGED_MEMBERS = 51
PAGE_SIZE = 50


async def decision_for(
    harness: IdentityHarness, actor: UUID, object_key: str = ANCHOR
) -> RecordDecision:
    authorization = await harness.container.get(RecordAuthorization)
    uow = await harness.container.get(IUnitOfWork)
    return await uow.execute(
        lambda: authorization.resolve(actor, object_key), read=True
    )


async def snapshot(
    harness: IdentityHarness,
    actor: UUID,
    record: UUID,
    version: int,
    *,
    endpoint: tuple[str, str] = (ANCHOR, FIELDS[0]),
) -> dict[str, object]:
    object_key, field = endpoint
    decision = await decision_for(harness, actor, object_key)
    return await (await harness.container.get(FieldEditing)).value_snapshot(
        actor,
        FieldAddress(object_key, record, field),
        version,
        model_revision=decision.model_revision,
        policy_revision=decision.policy.revision,
    )


@pytest.mark.parametrize("count", [49, 50, 51, 1000])
def test_explicit_complete_snapshot_uses_only_identity_projections(count: int) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, count, owner=admin.id)
        reader = await harness.container.get(RecordReader)
        repository = await harness.container.get(RecordRepository)
        calculations = await harness.container.get(ICalculationRuntime)
        with (
            patch.object(reader, "get", wraps=reader.get) as reads,
            patch.object(repository, "identities", wraps=repository.identities) as ids,
            patch.object(
                calculations, "read", side_effect=AssertionError("No virtual reads")
            ),
            patch.object(
                reader, "related_previews", side_effect=AssertionError("No labels")
            ),
        ):
            result = await snapshot(harness, admin.id, fixture.anchors[0], 1)
        assert result["value"] == [str(item) for item in fixture.targets]
        assert result["atVersion"] == 1
        assert "record" not in result
        assert ids.call_count == 1
        assert reads.call_count == UPDATED_VERSION
        assert all(
            not call.kwargs["projection"].field_ids for call in reads.call_args_list
        )

    run_identity_scenario(scenario, timeout=60)


def test_thousand_relations_save_with_scalar_and_no_lost_unloaded_ids() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 1000, owner=admin.id)
        writer = await harness.container.get(RecordWriter)
        extra = await writer.create(TARGET, {"name": "Extra"})
        commands = await harness.container.get(AuthorizedRecordCommands)
        model = (await decision_for(harness, admin.id)).model_revision
        updated = await commands.update(
            admin.id,
            ANCHOR,
            fixture.anchors[0],
            RecordPatch(
                1,
                model,
                {
                    "name": "Scalar and relation together",
                    FIELDS[0]: {
                        "add": [str(extra.id)],
                        "remove": [str(fixture.targets[0])],
                    },
                },
            ),
        )
        assert updated.version == UPDATED_VERSION
        assert updated.values["name"] == "Scalar and relation together"
        current = await snapshot(harness, admin.id, fixture.anchors[0], 2)
        expected = {str(item) for item in fixture.targets[1:]} | {str(extra.id)}
        assert set(cast("list[str]", current["value"])) == expected
        # A complete legacy list is still valid beyond its former preview limit.
        unchanged = await commands.update(
            admin.id,
            ANCHOR,
            fixture.anchors[0],
            RecordPatch(2, model, {FIELDS[0]: sorted(expected)}),
        )
        assert unchanged.version == UPDATED_VERSION
        no_op = await commands.update(
            admin.id,
            ANCHOR,
            fixture.anchors[0],
            RecordPatch(2, model, {FIELDS[0]: {"add": [], "remove": []}}),
        )
        assert no_op.version == UPDATED_VERSION

    run_identity_scenario(scenario, timeout=60)


def test_delta_preserves_untouched_restricted_targets() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        member = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="relation-editor@example.com",
            display_name="Relation editor",
            password=password_value(),
        )
        fixture = await seed(harness, 1, 1, 51, owner=member.id, foreign_owner=admin.id)
        await grant(
            harness,
            admin.id,
            member.id,
            (
                Permission(ANCHOR, "read", "own"),
                Permission(ANCHOR, "update", "own"),
                Permission(ANCHOR, "relate", "own"),
                Permission(TARGET, "read", "own"),
                Permission(TARGET, "create", "all"),
                Permission(TARGET, "relate", "all"),
            ),
        )
        source = await decision_for(harness, member.id)
        target = await decision_for(harness, member.id, TARGET)
        commands = await harness.container.get(AuthorizedRecordCommands)
        extra = await commands.create(
            member.id, TARGET, RecordCreate(target.model_revision, {"name": "Owned"})
        )
        before = await snapshot(harness, member.id, fixture.anchors[0], 1)
        assert len(cast("list[str]", before["value"])) == PAGED_MEMBERS
        await commands.update(
            member.id,
            ANCHOR,
            fixture.anchors[0],
            RecordPatch(
                1,
                source.model_revision,
                {
                    "name": "Edited",
                    FIELDS[0]: {
                        "add": [str(extra.id)],
                        "remove": [str(fixture.targets[0])],
                    },
                },
            ),
        )
        after = await snapshot(harness, member.id, fixture.anchors[0], 2)
        assert set(cast("list[str]", after["value"])) == {
            str(item) for item in fixture.targets[1:]
        } | {str(extra.id)}
        assert str(fixture.targets[1]) in cast("list[str]", after["value"])

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize(
    "delta",
    [
        {"add": [], "remove": None},
        {"add": []},
        {"add": [], "remove": [], "unknown": True},
        {"add": ["not-a-uuid"], "remove": []},
        {
            "add": ["00000000-0000-4000-8000-000000000099"],
            "remove": ["00000000-0000-4000-8000-000000000099"],
        },
    ],
)
def test_malformed_delta_does_not_commit_the_scalar(delta: dict[str, object]) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 2, owner=admin.id)
        model = (await decision_for(harness, admin.id)).model_revision
        with pytest.raises(ValueValidationError):
            await (await harness.container.get(AuthorizedRecordCommands)).update(
                admin.id,
                ANCHOR,
                fixture.anchors[0],
                RecordPatch(1, model, {"name": "Must roll back", FIELDS[0]: delta}),
            )
        assert (await snapshot(harness, admin.id, fixture.anchors[0], 1))["value"] == [
            str(item) for item in fixture.targets
        ]
        current = await (await harness.container.get(RecordReader)).get(
            ANCHOR, fixture.anchors[0]
        )
        assert current.values["name"] == f"{ANCHOR} 0000"

    run_identity_scenario(scenario)


def test_snapshot_fences_model_policy_version_and_concurrent_membership() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 51, owner=admin.id)
        decision = await decision_for(harness, admin.id)
        editing = await harness.container.get(FieldEditing)
        address = FieldAddress(ANCHOR, fixture.anchors[0], FIELDS[0])
        for model, policy, version, error in (
            ("0" * 64, decision.policy.revision, 1, ModelVersionConflictError),
            (
                decision.model_revision,
                decision.policy.revision + 1,
                1,
                PolicyConflictError,
            ),
            (
                decision.model_revision,
                decision.policy.revision,
                2,
                VersionConflictError,
            ),
        ):
            with pytest.raises(error):
                await editing.value_snapshot(
                    admin.id,
                    address,
                    version,
                    model_revision=model,
                    policy_revision=policy,
                )
        commands = await harness.container.get(AuthorizedRecordCommands)
        results = await asyncio.gather(
            snapshot(harness, admin.id, fixture.anchors[0], 1),
            commands.update(
                admin.id,
                ANCHOR,
                fixture.anchors[0],
                RecordPatch(
                    1,
                    decision.model_revision,
                    {FIELDS[0]: {"add": [], "remove": [str(fixture.targets[0])]}},
                ),
            ),
            return_exceptions=True,
        )
        before = results[0]
        if isinstance(before, dict):
            assert before["atVersion"] == 1
            assert len(cast("list[str]", before["value"])) == PAGED_MEMBERS
        else:
            assert isinstance(before, VersionConflictError), before
        assert not isinstance(results[1], BaseException), results[1]
        current = await snapshot(harness, admin.id, fixture.anchors[0], 2)
        assert len(cast("list[str]", current["value"])) == PAGE_SIZE

    run_identity_scenario(scenario, timeout=60)


def test_failed_locked_apply_rolls_back_membership_and_scalar() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 51, owner=admin.id)
        extra = await (await harness.container.get(RecordWriter)).create(
            TARGET, {"name": "Extra"}
        )
        repository = await harness.container.get(RelationRepository)
        original = repository.change_many

        async def fail_after_change(
            endpoint: RelationEndpoint,
            others: tuple[RecordReference, ...],
            *,
            add: bool,
        ) -> None:
            await original(endpoint, others, add=add)
            if add:
                message = "Injected failure after edge mutation"
                raise RuntimeError(message)

        model = (await decision_for(harness, admin.id)).model_revision
        with (
            patch.object(repository, "change_many", side_effect=fail_after_change),
            pytest.raises(RuntimeError, match="Injected failure"),
        ):
            await (await harness.container.get(AuthorizedRecordCommands)).update(
                admin.id,
                ANCHOR,
                fixture.anchors[0],
                RecordPatch(
                    1,
                    model,
                    {
                        "name": "Must roll back",
                        FIELDS[0]: {
                            "add": [str(extra.id)],
                            "remove": [str(fixture.targets[0])],
                        },
                    },
                ),
            )
        assert (await snapshot(harness, admin.id, fixture.anchors[0], 1))["value"] == [
            str(item) for item in fixture.targets
        ]
        current = await (await harness.container.get(RecordReader)).get(
            ANCHOR, fixture.anchors[0]
        )
        assert current.values["name"] == f"{ANCHOR} 0000"

    run_identity_scenario(scenario, timeout=60)


def test_inverse_delta_updates_both_endpoint_versions() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        await apply_test_definitions(harness, inverse_documents())
        writer = await harness.container.get(RecordWriter)
        anchor = await writer.create("BatchAnchor", {"name": "Anchor"})
        target = await writer.create("BatchTarget", {"name": "Target"})
        commands = await harness.container.get(AuthorizedRecordCommands)
        source_model = await decision_for(harness, admin.id, "BatchAnchor")
        first = await commands.update(
            admin.id,
            "BatchAnchor",
            anchor.id,
            RecordPatch(1, source_model.model_revision, {"targets": [str(target.id)]}),
        )
        assert first.version == UPDATED_VERSION
        inverse = await snapshot(
            harness,
            admin.id,
            target.id,
            UPDATED_VERSION,
            endpoint=("BatchTarget", "anchors"),
        )
        assert inverse["value"] == [str(anchor.id)]
        await commands.update(
            admin.id,
            "BatchTarget",
            target.id,
            RecordPatch(
                UPDATED_VERSION,
                str(inverse["modelRevision"]),
                {"anchors": {"add": [], "remove": [str(anchor.id)]}},
            ),
        )
        after = await snapshot(
            harness,
            admin.id,
            anchor.id,
            UPDATED_VERSION + 1,
            endpoint=("BatchAnchor", "targets"),
        )
        assert after["value"] == []
        inverse_after = await snapshot(
            harness,
            admin.id,
            target.id,
            UPDATED_VERSION + 1,
            endpoint=("BatchTarget", "anchors"),
        )
        assert inverse_after["value"] == []

    run_identity_scenario(scenario, timeout=60)


def test_pipeline_relation_effect_overrides_the_expanded_delta() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        actor, other, _service, config = await configured(harness)
        commands = await harness.container.get(AuthorizedRecordCommands)
        created = await commands.create(
            actor,
            OBJECT,
            RecordCreate(
                await revision(harness, actor),
                {"name": "Delta", "amount": 2, "watchers": [str(actor)]},
            ),
        )
        work = next(item for item in config.default.stages if item.role == "normal")
        updated = await commands.update(
            actor,
            OBJECT,
            created.id,
            RecordPatch(
                created.version,
                created.model_revision,
                {
                    "status": work.key,
                    "watchers": {"add": [], "remove": [str(actor)]},
                },
            ),
        )
        assert updated.version == created.version + 1
        assert set(
            cast(
                "list[str]",
                await relation_value(harness, actor, created.id, "watchers"),
            )
        ) == {str(actor), str(other)}

    run_identity_scenario(scenario, timeout=60)


@pytest.mark.parametrize(
    ("delta", "restore_before_save"), [(False, False), (True, False), (True, True)]
)
def test_hidden_and_newly_restored_edges_survive_visible_edits(
    *, delta: bool, restore_before_save: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 3, owner=admin.id)
        hidden, removed, retained = fixture.targets
        # Arrange an existing lifecycle tombstone; the lifecycle command itself
        # has its own acceptance. Restoration below uses the application writer.
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                update(identity_table)
                .where(identity_table.c.id == hidden)
                .values(deleted_at=datetime.now(UTC), version=UPDATED_VERSION)
            )
        before = await snapshot(harness, admin.id, fixture.anchors[0], 1)
        assert before["value"] == [str(removed), str(retained)]
        writer = await harness.container.get(RecordWriter)
        extra = await writer.create(TARGET, {"name": "Extra"})
        if restore_before_save:
            await writer.restore(TARGET, hidden, UPDATED_VERSION, actor_id=admin.id)
        values: object = (
            {"add": [str(extra.id)], "remove": [str(removed)]}
            if delta
            else [str(retained), str(extra.id)]
        )
        model = (await decision_for(harness, admin.id)).model_revision
        await (await harness.container.get(AuthorizedRecordCommands)).update(
            admin.id,
            ANCHOR,
            fixture.anchors[0],
            RecordPatch(1, model, {"name": "Keep hidden link", FIELDS[0]: values}),
        )
        if not restore_before_save:
            await writer.restore(TARGET, hidden, UPDATED_VERSION, actor_id=admin.id)
        after = await snapshot(harness, admin.id, fixture.anchors[0], UPDATED_VERSION)
        assert set(cast("list[str]", after["value"])) == {
            str(hidden),
            str(retained),
            str(extra.id),
        }

    run_identity_scenario(scenario, timeout=60)


def test_unreadable_source_field_never_reads_membership_ids() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        member = await (await harness.container.get(UserAdministration)).create(
            admin.id,
            email="hidden-relation@example.com",
            display_name="Reader",
            password=password_value(),
        )
        fixture = await seed(harness, 1, 1, 51, owner=member.id)
        await grant(
            harness,
            admin.id,
            member.id,
            (
                Permission(ANCHOR, "read", "own"),
                Permission(ANCHOR, "read", "denied", FIELDS[0]),
            ),
        )
        repository = await harness.container.get(RecordRepository)
        with (
            patch.object(repository, "identities", wraps=repository.identities) as ids,
            pytest.raises(ValueValidationError, match="Field is not readable"),
        ):
            await snapshot(harness, member.id, fixture.anchors[0], 1)
        ids.assert_not_called()

    run_identity_scenario(scenario, timeout=60)


def test_expanded_delta_obeys_required_values_and_create_rejects_delta() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        fixture = await seed(harness, 1, 1, 2, owner=admin.id)
        documents = scaling_documents()
        fields = cast("dict[str, dict[str, object]]", documents[0]["fields"])
        fields[FIELDS[0]]["required"] = True
        await apply_test_definitions(harness, documents)
        commands = await harness.container.get(AuthorizedRecordCommands)
        model = (await decision_for(harness, admin.id)).model_revision
        with pytest.raises(ValueValidationError, match="cannot be empty"):
            await commands.update(
                admin.id,
                ANCHOR,
                fixture.anchors[0],
                RecordPatch(
                    1,
                    model,
                    {
                        "name": "Must roll back",
                        FIELDS[0]: {
                            "add": [],
                            "remove": [str(item) for item in fixture.targets],
                        },
                    },
                ),
            )
        reader = await harness.container.get(RecordReader)
        before = await reader.count(ANCHOR)
        with pytest.raises(ValueValidationError, match="on update"):
            await commands.create(
                admin.id,
                ANCHOR,
                RecordCreate(
                    model,
                    {
                        "name": "No partial record",
                        FIELDS[0]: {"add": [str(fixture.targets[0])], "remove": []},
                    },
                ),
            )
        assert await reader.count(ANCHOR) == before
        assert (await snapshot(harness, admin.id, fixture.anchors[0], 1))["value"] == [
            str(item) for item in fixture.targets
        ]

    run_identity_scenario(scenario, timeout=60)
