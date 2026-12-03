"""Exercise portable object archives in independent PostgreSQL installations."""

from __future__ import annotations

import json
from decimal import Decimal
from functools import partial
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, select

from mp_crm.core.access.authorization import RecordAuthorization
from mp_crm.core.access.binding_change import BindingChange
from mp_crm.core.access.bindings import AccessBindings
from mp_crm.core.access.catalogue import AccessCatalogue
from mp_crm.core.access.models import Permission
from mp_crm.core.access.record_commands import AuthorizedRecordCommands
from mp_crm.core.access.record_requests import RecordCreate
from mp_crm.core.access.role_policies import RolePolicies
from mp_crm.core.access.task_board_settings import TaskBoardSettings
from mp_crm.core.collaboration.attachments import RecordAttachments
from mp_crm.core.collaboration.conversations import RecordConversations
from mp_crm.core.collaboration.models import FeedFilter
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    decode_archive,
    decode_archive_with_identities,
    encode_archive,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.configuration.i_source_archive import ISourceArchive
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.identity.bootstrap_administrator import BootstrapAdministrator
from mp_crm.core.identity.user_administration import UserAdministration
from mp_crm.core.workflows.actions import Action
from mp_crm.core.workflows.administration import WorkflowAdministration
from mp_crm.core.workflows.definition import Definition
from mp_crm.core.workflows.executions import WorkflowExecutions
from mp_crm.core.workflows.human import WorkflowHumanTasks
from mp_crm.core.workflows.i_execution_repository import IWorkflowExecutionRepository
from mp_crm.files.i_storage import IBlobStorage
from mp_crm.orm.configuration.backup_administration import BackupAdministration
from mp_crm.orm.workflows.tables import runs, versions
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.reader import RecordReader
from mp_crm.records.task_boards import BoardChange, BoardDraft, TaskBoard
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import WorkerHost
from tests.test_access_postgres import current_policy_revision
from tests.test_calculations_metadata import relation_documents
from tests.test_calculations_postgres import set_test_project
from tests.test_identity_postgres import (
    IdentityHarness,
    password_value,
    run_identity_scenario,
)
from tests.test_option_catalogs import CATALOG_ID, catalog_document
from tests.test_pipelines_postgres import OBJECT, setup
from tests.test_task_context_postgres import context_entity
from tests.test_workflow_calls_postgres import graph
from tests.test_workflow_human_postgres import human_definition
from tests.test_workflow_runtime_postgres import finish

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable
    from typing import Literal

pytestmark = pytest.mark.integration


def _record_id(
    sections: dict[str, bytes], object_key: str, field: str, value: str
) -> UUID:
    rows = json.loads(sections[f"records:{object_key}"])
    (identity,) = (key for key, row in rows.items() if row["values"][field] == value)
    return UUID(identity)


async def _assert_restored_file(
    h: IdentityHarness,
    actor: UUID,
    record_id: UUID,
    collaboration: bytes,
    content: bytes,
) -> None:
    (file,) = (
        row
        for token, row in json.loads(collaboration).items()
        if token.startswith("mp_attachment/") and row["filename"] == "track.txt"
    )
    assert file["record_id"] == str(record_id)
    assert file["author_id"] == str(actor)
    attachments = await h.container.get(RecordAttachments)
    attachment = await attachments.get(actor, "AlbumBackup", UUID(file["id"]))
    storage = await h.container.get(IBlobStorage)
    assert await storage.get(attachment.backend, attachment.blob_key) == content
    conversations = await h.container.get(RecordConversations)
    history = await conversations.feed(actor, "AlbumBackup", record_id, FeedFilter())
    assert any(
        "name" in item["changes"]
        for item in cast("list[dict[str, dict[str, object]]]", history["items"])
    )


async def _check_aborted_restore(  # noqa: PLR0913 - explicit restore request.
    backup: BackupAdministration,
    uow: IUnitOfWork,
    actor: UUID,
    archive: bytes,
    keys: list[str],
    replace: dict[str, str],
) -> None:
    class AbortedRestoreError(RuntimeError):
        pass

    # Fail after DDL, records, attachments and metadata staging, immediately
    # before the outer commit. The next export must see the original model.
    before_keys = await uow.execute(lambda: backup.catalogue(actor))
    before = await uow.execute(lambda: backup.export(actor, before_keys))

    async def abort_restore() -> None:
        await backup.process(actor, archive, keys, replace, apply=True)
        raise AbortedRestoreError

    with pytest.raises(AbortedRestoreError):
        await uow.execute(abort_restore)
    assert await uow.execute(lambda: backup.catalogue(actor)) == before_keys
    rolled_back = await uow.execute(lambda: backup.export(actor, before_keys))
    assert decode_archive(rolled_back) == decode_archive(before)


def test_fresh_installation_and_idempotent_restore() -> None:  # noqa: PLR0915
    archives: list[bytes] = []
    keys: list[str] = []
    expected: list[UUID] = []
    sample = b"rendered recording"

    async def source(h: IdentityHarness) -> None:
        await h.install_runtime()
        bootstrap = await h.container.get(BootstrapAdministrator)
        admin = (
            await bootstrap.execute(
                email="archive-owner@example.com",
                display_name="Archive Owner",
                password=password_value(),
            )
        ).user
        configuration = await h.container.get(ConfigurationAdministration)
        raw = await configuration.export(admin.id)
        bundle = cast("dict[str, object]", raw["bundle"])
        cast("list[object]", bundle["entities"]).append(
            {
                "formatVersion": 2,
                "key": "AlbumBackup",
                "feedEnabled": True,
                "titleField": "name",
                "fields": {
                    "name": {"type": "short_text", "showInFeed": True},
                    "notes": {"type": "long_text"},
                    "producer": {"type": "relation"},
                },
                "relations": {
                    "producer": {
                        "kind": "many_to_one",
                        "sourceField": "producer",
                        "target": "User",
                    }
                },
            }
        )
        plan = await configuration.preview(admin.id, bundle)
        await configuration.publish(
            admin.id,
            bundle,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )
        uow = await h.container.get(IUnitOfWork)
        writer = await h.container.get(RecordWriter)
        album = await uow.execute(
            lambda: writer.create(
                "AlbumBackup", {"name": "First recording", "notes": "source"}
            )
        )
        backup = await h.container.get(BackupAdministration)

        async def seed_link() -> None:
            descriptor = (await backup.records.descriptors())["AlbumBackup"]
            await backup.records.uow.session.execute(
                descriptor.relations["producer"]
                .insert()
                .values(source_id=album.id, target_id=admin.id)
            )

        await uow.execute(seed_link)
        attachments = await h.container.get(RecordAttachments)
        storage = await h.container.get(IBlobStorage)
        attachment = await attachments.prepare(
            admin.id, "AlbumBackup", album.id, None, "track.txt", sample
        )
        await storage.put(attachment.blob_key, sample)
        await attachments.persist(admin.id, "AlbumBackup", attachment)
        expected.append(album.id)
        keys.extend(await uow.execute(lambda: backup.catalogue(admin.id)))
        archives.append(await uow.execute(lambda: backup.export(admin.id, keys)))

    async def target(h: IdentityHarness) -> None:
        await h.install_runtime()
        admin = await h.bootstrap()
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        incomplete = await uow.execute(
            lambda: backup.process(
                admin.id, archives[0], ["records:AlbumBackup"], {}, apply=False
            )
        )
        (missing,) = cast("list[dict[str, object]]", incomplete["issues"])
        assert missing["expected"] == "objectKey"
        assert (missing["reference"], missing["reason"]) == (
            "AlbumBackup",
            "missingTarget",
        )
        preview = await uow.execute(
            lambda: backup.process(admin.id, archives[0], keys, {}, apply=False)
        )
        assert int(str(preview["changedRecords"])) >= 1
        assert preview["issues"] == []
        conflicts = cast("list[dict[str, str]]", preview["conflicts"])
        assert any(row["section"] == "instancePreferences" for row in conflicts)
        replace = {row["token"]: row["revision"] for row in conflicts}
        await _check_aborted_restore(backup, uow, admin.id, archives[0], keys, replace)
        await uow.execute(
            lambda: backup.process(admin.id, archives[0], keys, replace, apply=True)
        )
        selection = ["records:AlbumBackup"]
        part = await uow.execute(
            lambda: backup.export(admin.id, [*selection, "collaboration"])
        )
        sections = decode_archive(part)
        local_id = _record_id(sections, "AlbumBackup", "name", "First recording")
        assert local_id != expected[0]
        album = json.loads(sections[selection[0]])[str(local_id)]
        assert album["relations"]["producer"][0]["target_id"] == str(admin.id)
        again = await uow.execute(
            lambda: backup.process(admin.id, archives[0], selection, {}, apply=True)
        )
        assert again["changedRecords"] == 0
        assert again["skippedConflicts"] == 1
        (duplicate,) = cast("list[dict[str, object]]", again["conflicts"])
        assert duplicate["item"] == str(local_id)
        assert duplicate["duplicate"] is True
        approved = await uow.execute(
            lambda: backup.process(
                admin.id,
                archives[0],
                selection,
                {str(duplicate["token"]): str(duplicate["revision"])},
                apply=True,
            )
        )
        assert approved["skippedConflicts"] == 0
        exact = await uow.execute(lambda: backup.export(admin.id, selection))
        assert decode_archive(exact)[selection[0]] == sections[selection[0]]
        await _check_incompatible_record_selection(
            backup, uow, admin.id, archives[0], expected[0]
        )
        users = await uow.execute(lambda: backup.export(admin.id, ["records:User"]))
        assert b"archive-owner@example.com" not in decode_archive(users)["records:User"]
        await _assert_restored_file(
            h, admin.id, local_id, sections["collaboration"], sample
        )
        writer = await h.container.get(RecordWriter)
        await uow.execute(
            lambda: writer.update(
                "AlbumBackup",
                local_id,
                album["identity"]["version"],
                {"name": "local", "notes": "keep me"},
            )
        )
        reimported = await uow.execute(
            lambda: backup.process(
                admin.id,
                archives[0],
                selection,
                {},
                apply=True,
                fields={"records:AlbumBackup": ["name"]},
            )
        )
        assert reimported["changedRecords"] == 1
        assert reimported["conflicts"] == []
        part = await uow.execute(lambda: backup.export(admin.id, selection))
        sections = decode_archive(part)
        new_id = _record_id(sections, "AlbumBackup", "name", "First recording")
        assert new_id not in {expected[0], local_id}
        data = json.loads(sections[selection[0]])
        assert set(data) == {str(local_id), str(new_id)}
        assert data[str(new_id)]["values"]["notes"] is None
        assert data[str(local_id)]["values"]["notes"] == "keep me"

    run_identity_scenario(source, timeout=100)
    run_identity_scenario(target, timeout=100)


async def _check_incompatible_record_selection(
    backup: BackupAdministration,
    uow: IUnitOfWork,
    actor: UUID,
    archive: bytes,
    record_id: UUID,
) -> None:
    selection = ["records:AlbumBackup"]
    sections = decode_archive(archive)

    async def process(content: bytes, *, apply: bool = False) -> dict[str, object]:
        return await uow.execute(
            lambda: backup.process(actor, content, selection, {}, apply=apply)
        )

    before = await uow.execute(lambda: backup.export(actor, selection))
    for target, issue in (
        (record_id, "invalidReference"),
        (uuid4(), "missingTarget"),
        (None, "unknownRecordColumn"),
    ):
        modified = sections.copy()
        rows = json.loads(sections[selection[0]])
        row = rows[str(record_id)]
        if target is None:
            row["values"]["uninstalled"] = "Should not be restored"
        else:
            row["relations"]["producer"][0]["target_id"] = str(target)
            row["values"]["notes"] = "Should not be restored"
        modified[selection[0]] = json.dumps(rows).encode()
        incompatible = encode_archive(modified)

        preview = await process(incompatible)
        assert preview["conflicts"] == []
        (problem,) = cast("list[dict[str, object]]", preview["issues"])
        assert problem["section"] == selection[0]
        assert problem["identity"] == str(record_id)
        assert problem["reason"] == issue
        assert problem["field"] == ("producer" if target else "uninstalled")
        assert problem["reference"] == (str(target) if target else "uninstalled")
        with pytest.raises(InvalidBackupError, match="Archive dependencies"):
            await process(incompatible, apply=True)
    current = await uow.execute(lambda: backup.export(actor, selection))
    assert decode_archive(current) == decode_archive(before)


def _assert_workflow_publisher_transfer(
    source: bytes, restored: bytes, target: UUID
) -> None:
    original = json.loads(source)
    transferred = json.loads(restored)
    assert original.keys() == transferred.keys()
    for key, row in original.items():
        if key.startswith("mp_workflow_version/"):
            archived = Definition.model_validate_json(row["definition_json"])
            assert archived.checksum() == row["checksum"]
            assert UUID(str(archived.trigger.config["publisherId"])) != target
            expected = json.loads(row["definition_json"])
            expected["trigger"]["config"]["publisherId"] = str(target)
            actual = transferred[key]
            assert json.loads(actual["definition_json"]) == expected
            assert actual == row | {
                "definition_json": actual["definition_json"],
                "checksum": Definition.model_validate(expected).checksum(),
            }
        else:
            assert row == transferred[key]


def test_immutable_workflow_versions_roundtrip_without_executions() -> None:  # noqa: PLR0915
    workflow_id = uuid4()
    archive = b""

    async def source(h: IdentityHarness) -> None:
        nonlocal archive
        await h.install_runtime()
        admin = await h.bootstrap()
        author = await h.container.get(WorkflowAdministration)
        draft: dict[str, object] = {
            "name": "Portable workflow",
            "trigger": {"kind": "action"},
            "graph": {
                "nodes": [
                    {"id": "start", "label": "Start", "kind": "trigger"},
                    {"id": "end", "label": "Finish", "kind": "end"},
                ],
                "edges": [{"source": "start", "target": "end"}],
            },
        }
        await author.save(admin.id, workflow_id, 0, "Portable workflow", draft)
        await author.publish(admin.id, workflow_id, 1)
        await author.save(
            admin.id, workflow_id, 2, "Revised", {**draft, "name": "Revised"}
        )
        await author.publish(admin.id, workflow_id, 3)
        executor = await h.container.get(WorkflowExecutions)
        await executor.invoke(admin.id, workflow_id, "source-only", {})
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        archive = await uow.execute(lambda: backup.export(admin.id, ["workflows"]))

    async def target(h: IdentityHarness) -> None:
        await h.install_runtime()
        admin = await h.bootstrap()
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)

        async def restore() -> dict[str, object]:
            return await backup.process(
                admin.id, archive, ["workflows"], {}, apply=True
            )

        assert (await uow.execute(restore))["conflicts"] == []
        readback = await uow.execute(lambda: backup.export(admin.id, ["workflows"]))
        _assert_workflow_publisher_transfer(
            decode_archive(archive)["workflows"],
            decode_archive(readback)["workflows"],
            admin.id,
        )
        executions = await h.container.get(IWorkflowExecutionRepository)
        current_version = await uow.execute(
            lambda: executions.published(workflow_id), read=True
        )
        assert (
            await uow.execute(
                lambda: executions.publication_actor(workflow_id, current_version.id),
                read=True,
            )
            is None
        )
        assert (await uow.execute(restore))["conflicts"] == []
        async with h.database.engine.connect() as conn:
            assert await conn.scalar(select(func.count()).select_from(versions)) == 2  # noqa: PLR2004
            assert await conn.scalar(select(func.count()).select_from(runs)) == 0
        # A forced replacement must preserve the already published graph.
        sections = decode_archive(readback)
        workflows = json.loads(sections["workflows"])
        key = next(key for key in workflows if key.startswith("mp_workflow_version/"))
        workflows[key]["checksum"] = "0" * 64
        damaged = encode_archive({"workflows": json.dumps(workflows).encode()})
        preview = await uow.execute(
            lambda: backup.process(admin.id, damaged, ["workflows"], {}, apply=False)
        )
        conflicts = cast("list[dict[str,str]]", preview["conflicts"])
        approved = {conflict["token"]: conflict["revision"] for conflict in conflicts}
        assert len(approved) == 1
        with pytest.raises(InvalidBackupError, match="immutable"):
            await uow.execute(
                lambda: backup.process(
                    admin.id, damaged, ["workflows"], approved, apply=True
                )
            )
        intact = await uow.execute(lambda: backup.export(admin.id, ["workflows"]))
        assert decode_archive(intact) == decode_archive(readback)

        author = await h.container.get(WorkflowAdministration)
        await author.set_active(admin.id, workflow_id, 4, active=False)
        preview = await uow.execute(
            lambda: backup.process(admin.id, archive, ["workflows"], {}, apply=False)
        )
        conflicts = cast("list[dict[str, str]]", preview["conflicts"])
        assert len(conflicts) == 1
        await uow.execute(
            lambda: backup.process(
                admin.id,
                archive,
                ["workflows"],
                {row["token"]: row["revision"] for row in conflicts},
                apply=True,
            )
        )
        assert (await uow.execute(restore))["conflicts"] == []

    run_identity_scenario(source)
    run_identity_scenario(target)


async def _add_portable_metadata(h: IdentityHarness, actor: UUID) -> None:
    configuration = await h.container.get(ConfigurationAdministration)
    state = await configuration.export(actor)
    bundle = cast("dict[str, object]", state["bundle"])
    entities = cast("list[dict[str, object]]", bundle["entities"])
    entities.extend(relation_documents())
    pipeline = next(entity for entity in entities if entity["key"] == OBJECT)
    fields = cast("dict[str, object]", pipeline["fields"])
    fields["classification"] = {
        "type": "enum",
        "config": {"optionSource": {"kind": "catalog", "catalogId": CATALOG_ID}},
    }
    cast("list[object]", bundle["catalogs"]).append(catalog_document())
    cast("list[object]", bundle["layouts"]).append(
        {
            "formatVersion": 3,
            "entity": "CalcProject",
            "kind": "kanban",
            "fields": ["name", "total"],
        }
    )
    plan = await configuration.preview(actor, bundle)
    await configuration.publish(
        actor,
        bundle,
        expected_revision=str(plan["baseRevision"]),
        expected_source_digest=str(plan["sourceDigest"]),
    )


async def _add_portable_permissions(
    h: IdentityHarness, actor: UUID, rule: Permission
) -> tuple[UUID, UUID]:
    catalogue = await h.container.get(AccessCatalogue)
    role = await catalogue.create(actor, "Role", {"name": "Archive reader"})
    users = await h.container.get(UserAdministration)
    member = await users.create(
        actor,
        email="archive-reader@example.com",
        display_name="Archive reader",
        password=password_value(),
    )
    policies = await h.container.get(RolePolicies)
    await policies.replace(actor, role.id, await current_policy_revision(h), (rule,))
    bindings = await h.container.get(AccessBindings)
    await bindings.set(
        actor,
        BindingChange(
            "user_role",
            member.id,
            role.id,
            await current_policy_revision(h),
            enabled=True,
        ),
    )
    return role.id, member.id


async def _add_workflow_hook(
    h: IdentityHarness, workflow_id: UUID, action_id: UUID, action_workflow_id: UUID
) -> UUID:
    actor, pipelines, configuration = await setup(h)
    author = await h.container.get(WorkflowAdministration)
    await author.save_action(
        actor,
        action_id,
        0,
        Action.model_validate(
            {
                "key": "inspect_classification",
                "label": "Inspect classification",
                "object_key": OBJECT,
                "placements": [{"surface": "record", "position": 10}],
            }
        ),
    )
    draft: dict[str, object] = {
        "name": "Transition hook",
        "trigger": {"kind": "pipeline_transition", "object_key": OBJECT},
        "graph": {
            "nodes": [
                {"id": "start", "label": "Start", "kind": "trigger"},
                {"id": "end", "label": "Finish", "kind": "end"},
            ],
            "edges": [{"source": "start", "target": "end"}],
        },
    }
    await author.save(actor, workflow_id, 0, "Transition hook", draft)
    await author.publish(actor, workflow_id, 1)
    model = configuration.default
    transitions = (
        model.transitions[0].model_copy(update={"workflow_ids": (workflow_id,)}),
        *model.transitions[1:],
    )
    await pipelines.put(
        actor,
        OBJECT,
        configuration.model_copy(
            update={
                "pipelines": (model.model_copy(update={"transitions": transitions}),)
            }
        ),
        1,
    )
    action_draft = draft | {
        "trigger": {"kind": "action", "config": {"actionId": str(action_id)}}
    }
    await author.save(actor, workflow_id, 2, "Transition hook", action_draft)
    await author.save(actor, action_workflow_id, 0, "Portable action", action_draft)
    await author.publish(actor, action_workflow_id, 1)
    return actor


async def _add_linked_records(h: IdentityHarness, actor: UUID) -> tuple[UUID, UUID]:
    writer = await h.container.get(RecordWriter)
    project = await writer.create("CalcProject", {"name": "Portable project"})
    item = await writer.create(
        "CalcItem", {"name": "Portable line", "amount": "8.25", "status": "paid"}
    )
    await set_test_project(h, actor, item, project)
    return project.id, item.id


async def _assert_calculated_records(
    h: IdentityHarness,
    source_ids: tuple[UUID, UUID],
    readback: dict[str, bytes],
) -> None:
    project_id = _record_id(readback, "CalcProject", "name", "Portable project")
    item_id = _record_id(readback, "CalcItem", "name", "Portable line")
    assert {project_id, item_id}.isdisjoint(source_ids)
    restored_item = json.loads(readback["records:CalcItem"])[str(item_id)]
    assert restored_item["relations"]["project"][0]["target_id"] == str(project_id)
    reader = await h.container.get(RecordReader)
    project = await reader.get("CalcProject", project_id)
    assert project.values["total"] == Decimal("8.25")
    assert project.values["paidTotal"] == Decimal("8.25")
    item = await reader.get("CalcItem", item_id)
    assert item.values["projectName"] == "Portable project"


async def _assert_restored_permissions(
    h: IdentityHarness,
    actor: UUID,
    principals: tuple[UUID, UUID],
    rule: Permission,
    readback: dict[str, bytes],
) -> None:
    role_id = _record_id(readback, "Role", "name", "Archive reader")
    member_id = _record_id(readback, "User", "email", "archive-reader@example.com")
    assert {role_id, member_id}.isdisjoint(principals)
    binding = pack_json([str(member_id), str(role_id)]).decode()
    access = json.loads(readback["access"])
    assert access[f"access_user_role/{binding}"] == {
        "source_id": str(member_id),
        "target_id": str(role_id),
    }
    assert all(
        str(identity) not in readback["access"].decode() for identity in principals
    )
    policies = await h.container.get(RolePolicies)
    assert (await policies.get(actor, role_id)).permissions == (rule,)


async def _assert_restore_is_atomic(
    h: IdentityHarness, actor: UUID, restore: Callable[[], Awaitable[dict[str, object]]]
) -> None:
    backup = await h.container.get(BackupAdministration)
    uow = await h.container.get(IUnitOfWork)
    repository = await h.container.get(IConfigurationRepository)
    sources = await h.container.get(ISourceArchive)
    original = await uow.execute(repository.export, read=True)
    original_source, _ = await sources.read(original)
    original_keys = await uow.execute(lambda: backup.catalogue(actor), read=True)
    original_archive = await uow.execute(
        lambda: backup.export(actor, original_keys), read=True
    )

    async def fail_after_restore() -> None:
        await restore()
        message = "Failure after restoring the selected archive"
        raise RuntimeError(message)

    with pytest.raises(RuntimeError, match="Failure after restoring"):
        await uow.execute(fail_after_restore)
    rolled_back = await uow.execute(repository.export, read=True)
    assert rolled_back == original
    recovered_source, _ = await sources.read(rolled_back)
    assert recovered_source == original_source
    assert (
        await uow.execute(lambda: backup.catalogue(actor), read=True) == original_keys
    )
    after_failure = await uow.execute(
        lambda: backup.export(actor, original_keys), read=True
    )
    assert decode_archive(after_failure) == decode_archive(original_archive)


def _archive_with_wrong_transition_owner(archive: bytes, workflow_id: UUID) -> bytes:
    sections, hints = decode_archive_with_identities(archive)
    rows = cast("dict[str, dict[str, object]]", json.loads(sections["workflows"]))
    version = next(
        row
        for key, row in rows.items()
        if key.startswith("mp_workflow_version/")
        and row["workflow_id"] == str(workflow_id)
    )
    definition = Definition.model_validate_json(str(version["definition_json"]))
    wrong_owner = definition.model_copy(
        update={
            "trigger": definition.trigger.model_copy(update={"object_key": "CalcItem"})
        }
    )
    version["definition_json"] = wrong_owner.model_dump_json()
    version["checksum"] = wrong_owner.checksum()
    sections["workflows"] = pack_json(rows)
    return encode_archive(sections, identity_hints=hints)


def test_complex_archive_restores_with_selected_published_workflow() -> None:
    workflow_id, action_id, action_workflow_id = uuid4(), uuid4(), uuid4()
    metadata = [
        f"entity:{OBJECT}",
        "entity:CalcProject",
        "entity:CalcItem",
        f"pipeline:{OBJECT}",
        "layout:CalcProject:kanban",
        "catalogs",
        f"workflowAction:{action_id}",
    ]
    keys = [
        *metadata,
        "records:Role",
        "records:User",
        "records:CalcProject",
        "records:CalcItem",
        "access",
        "workflows",
    ]
    rule = Permission(OBJECT, "read", "all", "classification")
    principals: tuple[UUID, UUID] | None = None
    records: tuple[UUID, UUID] | None = None
    archive = b""

    async def source(h: IdentityHarness) -> None:
        nonlocal archive, principals, records
        await h.install_runtime()
        actor = await _add_workflow_hook(h, workflow_id, action_id, action_workflow_id)
        await _add_portable_metadata(h, actor)
        principals = await _add_portable_permissions(h, actor, rule)
        records = await _add_linked_records(h, actor)
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        archive = await uow.execute(lambda: backup.export(actor, keys))

    async def target(h: IdentityHarness) -> None:
        await h.install_runtime()
        admin = await h.bootstrap()
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        repository = await h.container.get(IConfigurationRepository)
        sources = await h.container.get(ISourceArchive)
        initial = await uow.execute(
            lambda: backup.process(admin.id, archive, None, {}, apply=False)
        )
        conflicts = cast("list[dict[str, str]]", initial["conflicts"])
        approve = {row["token"]: row["revision"] for row in conflicts}

        for invalid_archive, selection in (
            (archive, keys[:-1]),
            (_archive_with_wrong_transition_owner(archive, workflow_id), keys),
        ):
            with pytest.raises(
                ValueValidationError, match="pipeline-transition workflow"
            ):
                await uow.execute(
                    partial(
                        backup.process,
                        admin.id,
                        invalid_archive,
                        selection,
                        approve,
                        apply=True,
                    )
                )

        async def restore() -> dict[str, object]:
            return await backup.process(admin.id, archive, keys, approve, apply=True)

        await _assert_restore_is_atomic(h, admin.id, restore)

        await uow.execute(restore)
        executions = await h.container.get(IWorkflowExecutionRepository)
        assert await uow.execute(
            lambda: executions.accepts_pipeline_hook(workflow_id, OBJECT), read=True
        )
        action_version = await uow.execute(
            lambda: executions.published(action_workflow_id), read=True
        )
        assert action_version.definition.trigger.config["actionId"] == str(action_id)
        readback = decode_archive(
            await uow.execute(lambda: backup.export(admin.id, keys), read=True)
        )
        assert records is not None
        await _assert_calculated_records(h, records, readback)
        exported = decode_archive(archive)
        assert {key: readback[key] for key in metadata} == {
            key: exported[key] for key in metadata
        }
        _assert_workflow_publisher_transfer(
            exported["workflows"], readback["workflows"], admin.id
        )
        assert principals is not None
        await _assert_restored_permissions(h, admin.id, principals, rule, readback)
        restored = await uow.execute(repository.export, read=True)
        restored_source, _ = await sources.read(restored)
        assert restored_source == restored

    run_identity_scenario(source)
    run_identity_scenario(target)


def test_backup_rejects_an_omitted_called_workflow() -> None:
    callee_id, caller_id = uuid4(), uuid4()
    complete_archive = b""

    async def source(h: IdentityHarness) -> None:
        nonlocal complete_archive
        await h.install_runtime()
        admin = await h.bootstrap()
        author = await h.container.get(WorkflowAdministration)
        await author.save(
            admin.id,
            callee_id,
            0,
            "Callee",
            {
                "name": "Callee",
                "trigger": {"kind": "subworkflow"},
                "graph": graph({"id": "end", "kind": "end", "label": "Finish"}),
            },
        )
        await author.publish(admin.id, callee_id, 1)
        await author.save(
            admin.id,
            caller_id,
            0,
            "Caller",
            {
                "name": "Caller",
                "trigger": {"kind": "action"},
                "graph": graph(
                    {
                        "id": "child",
                        "kind": "call",
                        "label": "Call",
                        "config": {"workflowId": str(callee_id), "mode": "inputs"},
                    },
                    {"id": "end", "kind": "end", "label": "Finish"},
                ),
            },
        )
        await author.publish(admin.id, caller_id, 1)
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        complete_archive = await uow.execute(
            lambda: backup.export(admin.id, ["workflows"]), read=True
        )

    async def target(h: IdentityHarness) -> None:
        await h.install_runtime()
        admin = await h.bootstrap()
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        sections, hints = decode_archive_with_identities(complete_archive)
        rows = cast("dict[str, dict[str, object]]", json.loads(sections["workflows"]))
        sections["workflows"] = pack_json(
            {
                key: row
                for key, row in rows.items()
                if str(callee_id) not in {row["id"], row.get("workflow_id")}
            }
        )
        missing_callee = encode_archive(sections, identity_hints=hints)
        with pytest.raises(
            ValueValidationError, match="Called workflow must be published"
        ):
            await uow.execute(
                lambda: backup.process(
                    admin.id, missing_callee, ["workflows"], {}, apply=False
                ),
                read=True,
            )
        await uow.execute(
            lambda: backup.process(
                admin.id, complete_archive, ["workflows"], {}, apply=True
            )
        )
        actual = await uow.execute(
            lambda: backup.export(admin.id, ["workflows"]), read=True
        )
        _assert_workflow_publisher_transfer(
            decode_archive(complete_archive)["workflows"],
            decode_archive(actual)["workflows"],
            admin.id,
        )

    run_identity_scenario(source)
    run_identity_scenario(target)


CRM_BOARD_OBJECT = "BoardArchiveProject"


async def _task_board_owner_id(h: IdentityHarness, actor: UUID, key: str) -> UUID:
    uow = await h.container.get(IUnitOfWork)
    authorization = await h.container.get(RecordAuthorization)
    model = await uow.execute(lambda: authorization.resolve(actor, key), read=True)
    return model.definition.id


async def _make_task_board_owner(
    h: IdentityHarness,
    actor: UUID,
    owner_kind: Literal["record", "crm"],
    key: str = CRM_BOARD_OBJECT,
) -> UUID:
    if owner_kind == "crm":
        configuration = await h.container.get(ConfigurationAdministration)
        bundle = cast(
            "dict[str, object]", (await configuration.export(actor))["bundle"]
        )
        cast("list[object]", bundle["entities"]).append(
            context_entity(key, enabled=True)
        )
        plan = await configuration.preview(actor, bundle)
        await configuration.publish(
            actor,
            bundle,
            expected_revision=str(plan["baseRevision"]),
            expected_source_digest=str(plan["sourceDigest"]),
        )
        return await _task_board_owner_id(h, actor, key)
    uow = await h.container.get(IUnitOfWork)
    authorization = await h.container.get(RecordAuthorization)
    model = await uow.execute(
        lambda: authorization.resolve(actor, "TaskList"), read=True
    )
    commands = await h.container.get(AuthorizedRecordCommands)
    task_list = await commands.create(
        actor, "TaskList", RecordCreate(model.model_revision, {"name": "Planning"})
    )
    return task_list.id


def _archive_without_board_list_settings(
    archive: bytes, board_id: UUID, owner_reference: str
) -> bytes:
    sections = decode_archive(archive)
    rows = cast("dict[str, dict[str, object]]", json.loads(sections["settings"]))
    board_key = f"mp_task_board/{pack_json([str(board_id)]).decode()}"
    assert rows[board_key]["list_id"] == owner_reference
    parent_key = f"mp_task_board_list/{pack_json([owner_reference]).decode()}"
    owner = rows.pop(parent_key)
    assert owner["list_id"] == owner_reference
    if owner_reference == CRM_BOARD_OBJECT:
        assert owner["crm_owner"] == owner_reference
    sections["settings"] = pack_json(rows)
    return encode_archive(sections)


def _assert_restored_board_graph(
    source: TaskBoard,
    target: TaskBoard,
) -> None:
    assert target.id != source.id
    assert target.key == source.key
    assert target.name == source.name
    source_stages = {stage.key: stage.id for stage in source.stages}
    target_stages = {stage.key: stage.id for stage in target.stages}
    assert source_stages.keys() == target_stages.keys()
    assert set(target_stages.values()).isdisjoint(source_stages.values())
    assert {edge.id for edge in target.transitions}.isdisjoint(
        edge.id for edge in source.transitions
    )
    remap = {source_stages[key]: identity for key, identity in target_stages.items()}
    assert target.default_stage_id == remap[source.default_stage_id]
    assert target.entry_stage_ids == tuple(
        remap[identity] for identity in source.entry_stage_ids
    )
    assert [(edge.from_stage_id, edge.to_stage_id) for edge in target.transitions] == [
        (remap[edge.from_stage_id], remap[edge.to_stage_id])
        for edge in source.transitions
    ]


async def _place_archive_task(
    h: IdentityHarness,
    actor: UUID,
    owner_kind: Literal["record", "crm"],
    list_id: UUID,
    board_id: UUID,
) -> None:
    uow = await h.container.get(IUnitOfWork)
    auth = await h.container.get(RecordAuthorization)
    decision = await uow.execute(lambda: auth.resolve(actor, "Task"), read=True)
    values: dict[str, object] = {
        "name": "Task on archived board",
        "boardId": str(board_id),
        "typeId": "task",
    }
    if owner_kind == "record":
        values["lists"] = [str(list_id)]
    commands = await h.container.get(AuthorizedRecordCommands)
    task = await commands.create(
        actor,
        "Task",
        RecordCreate(
            decision.model_revision,
            values,
            crm_object=CRM_BOARD_OBJECT if owner_kind == "crm" else None,
        ),
    )
    assert task.values["boardId"] == str(board_id)


def _assert_restored_board_task(
    source: dict[str, bytes],
    target: dict[str, bytes],
    board: TaskBoard,
    owner_kind: Literal["record", "crm"],
    list_id: UUID,
) -> None:
    name = "Task on archived board"
    source_task = _record_id(source, "Task", "name", name)
    task_id = _record_id(target, "Task", "name", name)
    assert task_id != source_task
    task = json.loads(target["records:Task"])[str(task_id)]
    assert task["values"]["boardId"] == str(board.id)
    assert task["values"]["stageId"] == str(board.default_stage_id)
    if owner_kind == "crm":
        locations = json.loads(target["collaboration"])
        assert locations[f'mp_task_list_location/["{task_id}"]'] == {
            "task_id": str(task_id),
            "kind": "crm",
            "crm_id": CRM_BOARD_OBJECT,
        }
    else:
        assert task["relations"]["lists"][0]["target_id"] == str(list_id)


@pytest.mark.parametrize("owner_kind", ["record", "crm"])
def test_full_backup_restores_task_board_with_its_owner(  # noqa: PLR0915 - independent source and target.
    owner_kind: Literal["record", "crm"],
) -> None:
    board_id = uuid4()
    other_board_id = uuid4()
    other_key = "BoardArchiveOrder"
    list_id: UUID | None = None
    other_list_id: UUID | None = None
    archive = b""
    selection: list[str] = []

    async def source(h: IdentityHarness) -> None:
        nonlocal archive, list_id, other_list_id, selection
        await h.install_runtime()
        actor = (await h.bootstrap()).id
        uow = await h.container.get(IUnitOfWork)
        list_id = await _make_task_board_owner(h, actor, owner_kind)
        settings = await h.container.get(TaskBoardSettings)
        await settings.save(
            actor,
            list_id,
            BoardChange(
                expectedRevision=0,
                boards=(
                    BoardDraft(
                        id=board_id,
                        key="planning",
                        name="Release planning",
                        allowedTypeIds=("task",),
                    ),
                ),
            ),
        )
        await _place_archive_task(h, actor, owner_kind, list_id, board_id)
        if owner_kind == "crm":
            other_list_id = await _make_task_board_owner(h, actor, "crm", other_key)
            await settings.save(
                actor,
                other_list_id,
                BoardChange(
                    expectedRevision=0,
                    boards=(
                        BoardDraft(
                            id=other_board_id,
                            key="planning",
                            name="Release planning",
                            allowedTypeIds=("task",),
                        ),
                    ),
                ),
            )
        backup = await h.container.get(BackupAdministration)
        selection = await uow.execute(lambda: backup.catalogue(actor), read=True)
        archive = await uow.execute(lambda: backup.export(actor, selection), read=True)

    async def target(h: IdentityHarness) -> None:
        await h.install_runtime()
        actor = (await h.bootstrap()).id
        assert list_id is not None
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        report = await uow.execute(
            lambda: backup.process(actor, archive, None, {}, apply=False), read=True
        )
        assert "unresolvedCrmOwners" not in report
        conflicts = cast("list[dict[str, str]]", report["conflicts"])
        approve = {row["token"]: row["revision"] for row in conflicts}

        before = await uow.execute(
            lambda: backup.export(actor, ["settings", "records:TaskList"]), read=True
        )
        missing_list_settings = _archive_without_board_list_settings(
            archive, board_id, CRM_BOARD_OBJECT if owner_kind == "crm" else str(list_id)
        )
        for apply in (False, True):
            with pytest.raises(
                InvalidBackupError, match="Archive dependencies cannot be resolved"
            ):
                await uow.execute(
                    partial(
                        backup.process,
                        actor,
                        missing_list_settings,
                        selection,
                        approve,
                        apply=apply,
                    ),
                    read=not apply,
                )
        after = await uow.execute(
            lambda: backup.export(actor, ["settings", "records:TaskList"]), read=True
        )
        assert decode_archive(after) == decode_archive(before)

        await uow.execute(
            lambda: backup.process(
                actor,
                archive,
                selection,
                approve,
                apply=True,
            )
        )
        if owner_kind == "crm":
            target_owner = await _task_board_owner_id(h, actor, CRM_BOARD_OBJECT)
        else:
            target_lists = decode_archive(
                await uow.execute(lambda: backup.export(actor, ["records:TaskList"]))
            )
            target_owner = _record_id(target_lists, "TaskList", "name", "Planning")
        assert target_owner != list_id
        settings = await h.container.get(TaskBoardSettings)
        catalogue = await settings.get(actor, target_owner)
        assert catalogue.revision == 1
        (restored,) = catalogue.boards
        source_settings = json.loads(decode_archive(archive)["settings"])
        source_board = source_settings[f'mp_task_board/["{board_id}"]']
        _assert_restored_board_graph(
            TaskBoard.model_validate(source_board["definition"]), restored
        )
        if owner_kind == "crm":
            assert other_list_id is not None
            other_target_owner = await _task_board_owner_id(h, actor, other_key)
            assert other_target_owner != other_list_id
            other = await settings.get(actor, other_target_owner)
            (other_restored,) = other.boards
            assert other_restored.id != restored.id
            other_source = source_settings[f'mp_task_board/["{other_board_id}"]']
            _assert_restored_board_graph(
                TaskBoard.model_validate(other_source["definition"]), other_restored
            )
        readback = await uow.execute(
            lambda: backup.export(actor, ["settings", "collaboration", "records:Task"]),
            read=True,
        )
        target_sections = decode_archive(readback)
        target_settings = json.loads(target_sections["settings"])
        target_board = target_settings[f'mp_task_board/["{restored.id}"]']
        assert target_board["list_id"] == (
            CRM_BOARD_OBJECT if owner_kind == "crm" else str(target_owner)
        )
        _assert_restored_board_task(
            decode_archive(archive), target_sections, restored, owner_kind, target_owner
        )
        preview = await uow.execute(
            lambda: backup.process(actor, archive, selection, {}, apply=False)
        )
        duplicates = {
            row["item"]
            for row in cast("list[dict[str, object]]", preview["conflicts"])
            if row.get("duplicate")
        }
        assert f'mp_task_board/["{restored.id}"]' in duplicates

    run_identity_scenario(source)
    run_identity_scenario(target)


def test_workflows_only_archive_runs_with_destination_administrator_reference() -> None:
    workflow_id = uuid4()
    archive = b""
    source_actor = ""

    async def source(h: IdentityHarness) -> None:
        nonlocal archive, source_actor
        await h.install_runtime()
        actor = await h.bootstrap()
        source_actor = str(actor.id)
        workflow = await h.container.get(WorkflowAdministration)
        await workflow.save(
            actor.id, workflow_id, 0, "Owner approval", human_definition(actor.id)
        )
        await workflow.publish(actor.id, workflow_id, 1)
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        archive = await uow.execute(lambda: backup.export(actor.id, ["workflows"]))

    async def destination(h: IdentityHarness) -> None:
        await h.install_runtime()
        actor = await h.bootstrap()
        assert str(actor.id) != source_actor
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        for apply in (False, True, True):
            report = await uow.execute(
                partial(
                    backup.process, actor.id, archive, ["workflows"], {}, apply=apply
                )
            )
            assert report["conflicts"] == []
            assert report["issues"] == []
        executions = await h.container.get(WorkflowExecutions)
        run = await executions.invoke(actor.id, workflow_id, "restored-owner", {})
        worker = await h.container.get(WorkerHost)
        await finish(worker)
        tasks = await h.container.get(WorkflowHumanTasks)
        (approval,) = await tasks.pending(actor.id)
        assert approval.run_id == run.id
        assert approval.assignee_id == actor.id
        await tasks.resolve(actor.id, approval.id, {"approved": True})
        await finish(worker)
        result = await executions.get(actor.id, run.id)
        assert result["status"] == "succeeded"
        assert result["result"] == {"approved": True, "comment": ""}

    run_identity_scenario(source)
    run_identity_scenario(destination)


def test_changed_user_with_an_existing_login_reports_unique_field_before_restore() -> (
    None
):
    async def scenario(h: IdentityHarness) -> None:
        await h.install_runtime()
        actor = await h.bootstrap()
        backup = await h.container.get(BackupAdministration)
        uow = await h.container.get(IUnitOfWork)
        key = "records:User"
        existing = await uow.execute(lambda: backup.export(actor.id, [key]))
        profile = json.loads(decode_archive(existing)[key])[str(actor.id)]
        incoming = str(uuid4())
        duplicate: dict[str, object] = {
            "identity": profile["identity"] | {"id": incoming},
            "values": profile["values"]
            | {
                "record_id": incoming,
                "displayName": "Different user",
                "isSystemAdministrator": False,
            },
            "relations": {},
        }
        archive = encode_archive({key: pack_json({incoming: duplicate})})
        plan = await uow.execute(
            lambda: backup.process(actor.id, archive, [key], {}, apply=False)
        )
        issues = cast("list[dict[str,object]]", plan["issues"])
        (email,) = (issue for issue in issues if issue["field"] == "email")
        assert email["reason"] == "uniqueConflict"
        assert email["reference"] == str(actor.id)
        assert profile["values"]["email"] not in json.dumps(issues)
        with pytest.raises(InvalidBackupError):
            await uow.execute(
                lambda: backup.process(actor.id, archive, [key], {}, apply=True)
            )
        after = await uow.execute(lambda: backup.export(actor.id, [key]))
        assert decode_archive(after) == decode_archive(existing)

    run_identity_scenario(scenario)
