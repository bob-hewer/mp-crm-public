"""Retained fields preserve native rows, including trash, and fence stale decisions."""

from __future__ import annotations

from dataclasses import replace
from typing import TYPE_CHECKING, cast
from uuid import UUID, uuid4

import pytest
from sqlalchemy import func, insert, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.errors import (
    ConfigurationConflictError,
    ConfigurationInvalidError,
)
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.orm.collaboration.tables import attachments, blob_deletions
from mp_crm.orm.configuration.backup_administration import BackupAdministration
from mp_crm.orm.configuration.field_retirements import (
    RetirementDecision,
    install_field_retirements,
    list_pending,
    prepare_retirements,
    resolve_retirement,
    strip_retirements,
)
from mp_crm.orm.configuration.retirement_administration import (
    FieldRetirementAdministration,
)
from mp_crm.records.registry import Registry
from mp_crm.records.schema_change import plan_changes
from mp_crm.records.storage import identity_table, objects_table, record_table
from tests.test_database_roles_postgres import run_roles_scenario
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from tests.test_database_roles_postgres import RoleHarness
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
PRESERVED_NUMBER = 27
MOVED_VERSION = 2


def _bundle(keys: tuple[str, ...]) -> ConfigurationBundle:
    return ConfigurationBundle.parse(
        {
            "formatVersion": 3,
            "catalogs": [],
            "pipelines": [],
            "layouts": [],
            "navigation": None,
            "translations": {
                "ru": {
                    "common": {},
                    "entities": {
                        "Ledger": {"fields": {k: "Название " + k for k in keys}}
                    },
                }
            },
            "entities": [
                {
                    "formatVersion": 2,
                    "persistence": "physical",
                    "key": "Ledger",
                    "titleField": "name",
                    "fields": {
                        "name": {"type": "short_text", "required": True},
                        **{k: {"type": "integer"} for k in keys},
                    },
                }
            ],
        }
    )


def _assert_source_deletion(
    operational: ConfigurationBundle, after_delete: ConfigurationBundle
) -> None:
    deletion_owner = operational.definitions[0]
    change = plan_changes(
        deletion_owner,
        after_delete.definitions[0],
        confirmed_field_ids=frozenset({deletion_owner.field("remove").id}),
    )
    assert [f.key for f in change.deletions] == ["remove"]


async def _verify_transfer_rollback(
    session: AsyncSession, current: ConfigurationBundle, decision: RetirementDecision
) -> None:
    transaction = await session.begin()
    await resolve_retirement(session, current, decision)
    await transaction.rollback()


def test_omitted_columns_restore_and_transfer_atomically() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        before = _bundle(("old", "spare", "occupied", "empty", "preserve", "remove"))
        incoming = _bundle(("spare", "occupied"))
        owner = before.definitions[0]
        table = record_table(owner)
        rid = uuid4()
        async with harness.database.engine.begin() as conn:
            await install_field_retirements(conn)

            await conn.execute(
                insert(objects_table).values(
                    id=owner.id,
                    key=owner.key,
                    snapshot=owner.snapshot,
                    title_field="name",
                )
            )
            await conn.run_sync(table.create)
            await conn.execute(
                insert(identity_table).values(
                    id=rid,
                    object_id=owner.id,
                    version=1,
                    created_at=func.now(),
                    updated_at=func.now(),
                    deleted_at=func.now(),
                )
            )
            await conn.execute(
                insert(table).values(
                    record_id=rid,
                    name="Trashed",
                    old=0,
                    occupied=1,
                    preserve=PRESERVED_NUMBER,
                    remove=3,
                )
            )
        async with AsyncSession(harness.database.engine) as session:
            async with session.begin():
                operational = await prepare_retirements(session, before, incoming)
                assert (
                    await strip_retirements(session, operational)
                ).digest == incoming.digest
                pending = {
                    row["fieldKey"]: row
                    for row in await list_pending(session, operational)
                }
                assert set(pending) == {"old", "preserve", "remove"}
                assert pending["old"]["title"] == "Название old"
                assert pending["old"]["targets"] == [
                    {"key": "spare", "title": "Название spare"}
                ]
                keep = RetirementDecision(
                    UUID(str(pending["preserve"]["decisionId"])),
                    "Ledger",
                    "preserve",
                    "keep",
                )
                await resolve_retirement(session, operational, keep)
                remove = RetirementDecision(
                    UUID(str(pending["remove"]["decisionId"])),
                    "Ledger",
                    "remove",
                    "delete",
                )
                with pytest.raises(ConfigurationInvalidError):
                    await resolve_retirement(session, operational, remove)

                after_delete = await resolve_retirement(
                    session, operational, replace(remove, confirmation="remove")
                )
                _assert_source_deletion(operational, after_delete)
                transfer = RetirementDecision(
                    UUID(str(pending["old"]["decisionId"])),
                    "Ledger",
                    "old",
                    "transfer",
                    "spare",
                )
                await session.execute(update(table).values(spare=9))
                with pytest.raises(ConfigurationConflictError):
                    await resolve_retirement(session, after_delete, transfer)
                assert await session.scalar(select(table.c.old)) == 0
                await session.execute(update(table).values(spare=None))

            await _verify_transfer_rollback(session, after_delete, transfer)
            async with session.begin():
                assert await session.scalar(select(table.c.spare)) is None
                assert (
                    await session.scalar(
                        select(identity_table.c.version).where(
                            identity_table.c.id == rid
                        )
                    )
                    == 1
                )
                after_move = await resolve_retirement(session, after_delete, transfer)
                assert await session.scalar(select(table.c.spare)) == 0
                assert (
                    await session.scalar(
                        select(identity_table.c.version).where(
                            identity_table.c.id == rid
                        )
                    )
                    == MOVED_VERSION
                )
                assert await list_pending(session, after_move) == []
                with pytest.raises(ConfigurationConflictError):
                    await resolve_retirement(session, after_move, transfer)
                restored = await prepare_retirements(
                    session, after_move, _bundle(("spare", "occupied", "preserve"))
                )
                assert not restored.definitions[0].field("preserve").archived
                assert (
                    await session.scalar(select(table.c.preserve)) == PRESERVED_NUMBER
                )

    run_identity_scenario(scenario)


def test_publisher_resolves_and_restores_a_backup_of_retained_data() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        admin = await harness.bootstrap()
        uow = await harness.container.get(IUnitOfWork)
        repo = await harness.container.get(IConfigurationRepository)
        administration = await harness.container.get(FieldRetirementAdministration)
        backups = await harness.container.get(BackupAdministration)
        base = await uow.execute(repo.export)
        payload = base.payload()
        cast("list[object]", payload["entities"]).extend(
            cast("list[object]", _bundle(("old", "spare")).payload()["entities"])
        )
        candidate = ConfigurationBundle.parse(payload)
        await uow.execute(
            lambda: repo.activate(candidate, base.digest, admin.id, frozenset())
        )
        async with harness.database.engine.begin() as conn:
            owner = await Registry().get(conn, "Ledger")
            rid = uuid4()
            await conn.execute(
                identity_table.insert().values(
                    id=rid,
                    object_id=owner.id,
                    version=1,
                    created_at=func.now(),
                    updated_at=func.now(),
                )
            )
            await conn.execute(
                record_table(owner)
                .insert()
                .values(record_id=rid, name="Invoice", old=0)
            )
        published = await uow.execute(repo.export)
        payload = published.payload()
        entities = cast("list[dict[str, object]]", payload["entities"])
        entity = next(item for item in entities if item["key"] == "Ledger")
        cast("dict[str, object]", entity["fields"]).pop("old")
        source = ConfigurationBundle.parse(payload)
        await uow.execute(
            lambda: repo.activate(
                source, published.digest, admin.id, frozenset(), manual=True
            )
        )
        assert (await uow.execute(repo.resources))["sourceDigest"] == source.digest
        snapshot = await uow.execute(
            lambda: backups.export(
                admin.id, ["entity:Ledger", "settings", "records:Ledger"]
            )
        )
        listing = await administration.pending(admin.id)
        old = cast("list[dict[str, object]]", listing["fields"])[0]
        decision = RetirementDecision(
            UUID(str(old["decisionId"])), "Ledger", "old", "transfer", "spare"
        )
        await uow.execute(lambda: administration.resolve(admin.id, decision))
        assert (await uow.execute(repo.resources))["sourceDigest"] == source.digest
        assert (await uow.execute(repo.export)).digest == source.digest
        async with harness.database.engine.connect() as conn:
            current = await Registry().get(conn, "Ledger")
            assert "old" not in {f.key for f in current.fields}
            assert await conn.scalar(select(record_table(current).c.spare)) == 0
        report = await uow.execute(
            lambda: backups.process(admin.id, snapshot, None, {}, apply=False)
        )
        revisions = {
            str(item["token"]): str(item["revision"])
            for item in cast("list[dict[str, object]]", report["conflicts"])
        }
        await uow.execute(
            lambda: backups.process(admin.id, snapshot, None, revisions, apply=True)
        )
        assert (await uow.execute(repo.resources))["sourceDigest"] == source.digest
        assert (await uow.execute(repo.export)).digest == source.digest
        async with harness.database.engine.connect() as conn:
            restored = await Registry().get(conn, "Ledger")
            assert restored.field("old").archived
            table = record_table(restored)
            rows = (
                await conn.execute(
                    select(table.c.record_id, table.c.old, table.c.spare)
                )
            ).all()
            # Restore identifies ordinary records by their contents and relations.
            # The destination kept the transfer, so the archive gets a fresh ID.
            assert [(row.old, row.spare) for row in rows if row.record_id == rid] == [
                (None, 0)
            ]
            assert [(row.old, row.spare) for row in rows if row.record_id != rid] == [
                (0, None)
            ]
        listing = await administration.pending(admin.id)
        assert (
            cast("list[dict[str, object]]", listing["fields"])[0]["fieldKey"] == "old"
        )

    run_identity_scenario(scenario, timeout=90)


@pytest.mark.parametrize("kind", ["short_text", "attachments"])
def test_publisher_transfers_custom_system_columns_with_restricted_role(
    kind: str,
) -> None:
    async def scenario(case: RoleHarness) -> None:
        repo = await case.publisher_container.get(IConfigurationRepository)
        uow = await case.publisher_container.get(IUnitOfWork)
        service = await case.publisher_container.get(FieldRetirementAdministration)
        async with case.owner.database.engine.connect() as conn:
            owner = await Registry().get(conn, "User")
            actor = await conn.scalar(select(record_table(owner).c.record_id))
            assert isinstance(actor, UUID)
        current = await uow.execute(repo.export)
        payload = current.payload()
        entity = next(
            item
            for item in cast("list[dict[str, object]]", payload["entities"])
            if item["key"] == "User"
        )
        fields = cast("dict[str, object]", entity["fields"])
        fields.update(customSource={"type": kind}, customDestination={"type": kind})
        introduced = ConfigurationBundle.parse(payload)
        await uow.execute(
            lambda: repo.activate(introduced, current.digest, actor, frozenset())
        )
        attachment_id = uuid4()
        stored = [str(attachment_id)] if kind == "attachments" else "retained"
        async with case.runtime.engine.begin() as conn:
            owner = await Registry().get(conn, "User")
            if kind == "attachments":
                await conn.execute(
                    attachments.insert().values(
                        id=attachment_id,
                        object_id=owner.id,
                        record_id=actor,
                        field_key="customSource",
                        author_id=actor,
                        created_at=func.now(),
                        filename="note.txt",
                        size=1,
                        checksum="0" * 64,
                        backend="test",
                        blob_key=str(attachment_id),
                    )
                )
            await conn.execute(update(record_table(owner)).values(customSource=stored))
        del fields["customSource"]
        logical = ConfigurationBundle.parse(payload)
        await uow.execute(
            lambda: repo.activate(
                logical, introduced.digest, actor, frozenset(), manual=True
            )
        )
        read_uow = await case.owner.container.get(IUnitOfWork)
        reader = await case.owner.container.get(FieldRetirementAdministration)
        listing = await read_uow.execute(lambda: reader.pending(actor), read=True)
        old = cast("list[dict[str, object]]", listing["fields"])[0]
        assert old["targets"] == [
            {"key": "customDestination", "title": "customDestination"}
        ]
        decision = RetirementDecision(
            UUID(str(old["decisionId"])),
            "User",
            "customSource",
            "transfer",
            "customDestination",
        )
        await uow.execute(lambda: service.resolve(actor, decision))
        async with case.runtime.engine.connect() as conn:
            owner = await Registry().get(conn, "User")
            assert await conn.scalar(
                select(record_table(owner).c.customDestination)
            ) == (tuple(stored) if isinstance(stored, list) else stored)
            if kind == "attachments":
                assert (
                    await conn.scalar(
                        select(attachments.c.field_key).where(
                            attachments.c.id == attachment_id
                        )
                    )
                    == "customDestination"
                )
        del fields["customDestination"]
        missing = ConfigurationBundle.parse(payload)
        await uow.execute(
            lambda: repo.activate(
                missing, logical.digest, actor, frozenset(), manual=True
            )
        )
        listing = await read_uow.execute(lambda: reader.pending(actor), read=True)
        item = cast("list[dict[str, object]]", listing["fields"])[0]
        delete = RetirementDecision(
            UUID(str(item["decisionId"])),
            "User",
            "customDestination",
            "delete",
            confirmation="customDestination",
        )
        await uow.execute(lambda: service.resolve(actor, delete))
        if kind == "attachments":
            async with case.runtime.engine.connect() as conn:
                assert (
                    await conn.scalar(
                        select(attachments.c.id).where(
                            attachments.c.id == attachment_id
                        )
                    )
                    is None
                )
                assert await conn.scalar(
                    select(blob_deletions.c.blob_key).where(
                        blob_deletions.c.blob_key == str(attachment_id)
                    )
                ) == str(attachment_id)

    run_roles_scenario(scenario)
