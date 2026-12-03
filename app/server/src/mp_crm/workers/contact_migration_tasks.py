"""Turn committed migration issues into ordinary administrator Tasks exactly once."""

from collections.abc import Callable, Sequence
from dataclasses import replace
from functools import partial
from uuid import NAMESPACE_URL, UUID, uuid5

from sqlalchemy import Row, select, update

from mp_crm.core.access.relations import AuthorizedRelations
from mp_crm.core.configuration.translation_parameters import ui_message
from mp_crm.core.contracts import IUnitOfWork
from mp_crm.core.execution.context import current_context, execution_context
from mp_crm.core.execution.models import RunResult
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.orm.configuration.translation_text import common_translations
from mp_crm.orm.contact_field_upgrade import contact_issues
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.presentation.i_preference_repository import IPreferenceRepository
from mp_crm.records.registry import Registry
from mp_crm.records.storage import (
    fields_table,
    identity_table,
    objects_table,
    record_table,
)
from mp_crm.records.writer import RecordWriter

ISSUES_PER_TASK = 100
_REASONS = {
    "invalid_format": "contactMigrationInvalidFormat",
    "normalization_constraint": "contactMigrationNormalizationConstraint",
    "duplicate_after_normalization": "contactMigrationDuplicateAfterNormalization",
    "computed_field_requires_review": "contactMigrationComputedFieldRequiresReview",
    "array_cannot_become_single_contact": "contactMigrationArrayCannotConvert",
    "collection_conflicts_with_title_or_index": "contactMigrationCollectionUsed",
    "invalid_default_requires_review": "contactMigrationInvalidDefaultRequiresReview",
}


def _description(
    rows: Sequence[Row[tuple[UUID, str, str, UUID | None, str]]],
    wording: Callable[[str], str],
) -> dict[str, object]:
    content: list[object] = [
        {
            "type": "paragraph",
            "content": [
                {
                    "type": "text",
                    "text": wording("contactMigrationIntro"),
                }
            ],
        }
    ]
    for row in rows:
        label = wording("contactMigrationIssueLabel").format(
            value1=row[1],
            value2=row[3] or wording("contactMigrationObjectSettings"),
            value3=row[2],
            value4=wording(_REASONS.get(row[4], "contactMigrationReview")),
        )
        item: dict[str, object] = {"type": "text", "text": label}
        if row[3] is not None:
            item["marks"] = [
                {"type": "link", "attrs": {"href": f"/records/{row[1]}/{row[3]}"}}
            ]
        content.append({"type": "paragraph", "content": [item]})
    return {"type": "doc", "content": content}


class ContactMigrationTasks:
    def __init__(  # noqa: PLR0913 - Current migration, record and preference collaborators.
        self,
        uow: IUnitOfWork,
        store: SqlAlchemyUnitOfWork,
        registry: Registry,
        writer: RecordWriter,
        relations: AuthorizedRelations,
        preferences: IPreferenceRepository,
    ) -> None:
        self._uow, self._store, self._registry = uow, store, registry
        self._writer, self._relations = writer, relations
        self._preferences = preferences

    async def once(self) -> RunResult:
        async def operation() -> RunResult:
            session = self._store.session
            user = record_table(await self._registry.get(session, "User"))
            admin = await session.scalar(
                select(user.c.record_id)
                .join(identity_table, identity_table.c.id == user.c.record_id)
                .where(
                    user.c.isSystemAdministrator.is_(True),
                    user.c.blockedAt.is_(None),
                    identity_table.c.deleted_at.is_(None),
                )
                .order_by(identity_table.c.created_at, user.c.record_id)
                .limit(1)
            )
            if admin is None:
                return RunResult(None, "idle")
            rows = (
                await session.execute(
                    select(
                        contact_issues.c.id,
                        objects_table.c.key,
                        fields_table.c.key,
                        contact_issues.c.record_id,
                        contact_issues.c.reason,
                    )
                    .join(
                        objects_table, objects_table.c.id == contact_issues.c.object_id
                    )
                    .join(fields_table, fields_table.c.id == contact_issues.c.field_id)
                    .where(
                        contact_issues.c.reported.is_(False),
                        contact_issues.c.resolved.is_(False),
                    )
                    .order_by(contact_issues.c.id)
                    .limit(ISSUES_PER_TASK)
                    .with_for_update(of=contact_issues, skip_locked=True)
                )
            ).all()
            if not rows:
                return RunResult(None, "idle")
            locale = str((await self._preferences.get(admin)).values["language"])
            overrides = await common_translations(session, locale)
            wording = partial(ui_message, locale, overrides=overrides)
            task_id = uuid5(
                NAMESPACE_URL,
                "mp-crm:contact-migration-report:"
                + ":".join(str(row[0]) for row in rows),
            )
            context = replace(
                current_context(),
                origin="maintenance",
                actor_user_id=SYSTEM_USER_ID,
                effective_user_id=SYSTEM_USER_ID,
                suppress_automation=True,
            )
            with execution_context(context):
                record = await self._writer.create(
                    "Task",
                    {
                        "name": wording("contactMigrationTitle"),
                        "description": _description(rows, wording),
                    },
                    record_id=task_id,
                    actor_id=SYSTEM_USER_ID,
                )
                await self._relations.initialize_owner(admin, record)
            await session.execute(
                update(contact_issues)
                .where(contact_issues.c.id.in_([row[0] for row in rows]))
                .values(reported=True, task_id=task_id)
            )
            return RunResult(None, "succeeded")

        return await self._uow.execute(operation)

    async def finish(self) -> None:
        while (await self.once()).status != "idle":
            pass
