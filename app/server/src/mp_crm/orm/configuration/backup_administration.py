"""Administrative backup orchestration using the ordinary configuration publisher."""

from functools import partial
from itertools import batched
from json import loads
from typing import cast
from uuid import UUID

from sqlalchemy import select, text

from mp_crm.calculations.catalogue import CalculationCatalogue
from mp_crm.core.access.i_access_repository import IAccessRepository
from mp_crm.core.config import Settings
from mp_crm.core.configuration.administration import ConfigurationAdministration
from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    decode_archive,
    encode_archive,
)
from mp_crm.core.configuration.backup_plan import RestorePlan, json_object, rows_in
from mp_crm.core.configuration.backup_projection import (
    archived_human_administrators,
    mapped_rows,
    relation_dependencies,
    system_role_mapping,
    validate_records,
)
from mp_crm.core.configuration.backup_resources import (
    configuration_sections,
    merge_configuration,
    pack_json,
)
from mp_crm.core.configuration.backup_task_owners import (
    TASK_SECTIONS,
    resolve_task_owners,
)
from mp_crm.core.configuration.bundle import ConfigurationBundle
from mp_crm.core.configuration.i_repository import IConfigurationRepository
from mp_crm.core.identity.authorization import require_administrator
from mp_crm.core.identity.i_account_repository import IAccountRepository
from mp_crm.core.identity.virtual_identity_models import SYSTEM_USER_ID
from mp_crm.orm.configuration.backup_identity_plan import plan_archive_rows
from mp_crm.orm.configuration.backup_permissions import validate_backup_permissions
from mp_crm.orm.configuration.backup_records import (
    BackupRecordStore,
    BackupRecordTable,
    Row,
    record_tables,
)
from mp_crm.orm.configuration.backup_supplement import SECTIONS, BackupSupplement
from mp_crm.orm.configuration.backup_workflows import prepare_workflow_restore
from mp_crm.orm.configuration.retirement_backup import restore_retained_columns
from mp_crm.orm.execution.cache_revisions import CACHE_DOMAINS, bump_revisions
from mp_crm.orm.resource_examples import FACTORY_RESOURCE_SECTIONS
from mp_crm.orm.workflows.restore_publication import workflow_restore_publication
from mp_crm.records.polymorphic_inverses import with_polymorphic_inverses


def _authored_backup_sections(plan: RestorePlan) -> dict[str, bytes]:
    sections: dict[str, bytes] = {}
    for token, row in plan.extras.get("workflows", {}).items():
        key = str(row.get("id"))
        if token.startswith("mp_workflow/"):
            draft = json_object(str(row.get("draft_json")).encode())
            sections[f"workflowDraft:{key}"] = pack_json(
                {"id": key, "name": row.get("name"), "draft": draft}
            )
        elif token.startswith("mp_workflow_action/"):
            definition = json_object(str(row.get("definition_json")).encode())
            sections[f"workflowAction:{key}"] = pack_json(
                {"id": key, "definition": definition}
            )
    if any(
        plan.schema[key] != sections[key]
        for key in sections.keys() & plan.schema.keys()
    ):
        msg = "Workflow backup contains conflicting authored documents"
        raise InvalidBackupError(msg)
    return sections | plan.schema


def _record_selection_issues(
    key: str,
    records: dict[str, set[tuple[str, str]]],
    invalid: set[str],
    selected: dict[str, set[str]],
    installed: dict[str, str],
) -> list[Row]:
    missing: set[str] = set()
    for identity, targets in records.items():
        if selected[identity] != {key} or installed.get(identity, key) != key:
            invalid.add(identity)
        for target, expected in targets:
            actual = (
                {installed[target]} if target in installed else selected.get(target)
            )
            if actual is None:
                missing.add(target)
            elif actual != {expected}:
                invalid.add(identity)
    return [
        {"section": f"records:{key}", "code": code, "count": count}
        for code, count in (
            ("incompatibleRecords", len(invalid)),
            ("missingTargets", len(missing)),
        )
        if count
    ]


class BackupAdministration:
    def __init__(  # noqa: PLR0913 - explicit backup service dependencies.
        self,
        settings: Settings,
        accounts: IAccountRepository,
        access: IAccessRepository,
        repository: IConfigurationRepository,
        configuration: ConfigurationAdministration,
        records: BackupRecordStore,
        supplement: BackupSupplement,
    ) -> None:
        self.publisher_role = settings.restore_publisher_role
        self.access = access
        self.supplement = supplement
        self.accounts, self.repository, self.configuration, self.records = (
            accounts,
            repository,
            configuration,
            records,
        )

    async def catalogue(self, actor: UUID) -> list[str]:
        await require_administrator(self.accounts, actor)
        bundle = await self.repository.export()
        return [
            *configuration_sections(bundle.payload()),
            *SECTIONS,
            *(f"records:{key}" for key in (await self.records.descriptors())),
        ]

    async def export(self, actor: UUID, selection: list[str]) -> bytes:
        await require_administrator(self.accounts, actor)
        bundle = await self.repository.export()
        schema = configuration_sections(bundle.payload())
        tables = await self.records.descriptors()
        sections: dict[str, bytes] = {}
        for key in selection:
            if key in schema:
                sections[key] = schema[key]
            elif key in SECTIONS:
                sections[key] = pack_json(await self.supplement.read(key))
            elif key.startswith("records:") and (table := tables.get(key[8:])):
                sections[key] = pack_json(await self.records.read(table))
            else:
                msg = f"Unknown backup section {key}"
                raise InvalidBackupError(msg)
        return encode_archive(sections)

    async def process(  # noqa: PLR0913 - shared preview and restore choices.
        self,
        actor: UUID,
        content: bytes,
        selection: list[str] | None,
        replacements: dict[str, str],
        *,
        apply: bool,
        fields: dict[str, list[str]] | None = None,
    ) -> dict[str, object]:
        await require_administrator(self.accounts, actor)
        archive = decode_archive(content)
        keys = set(archive if selection is None else selection)
        if "activeRuns" in keys:
            msg = "Transferring unfinished workflow runs is disabled"
            raise InvalidBackupError(msg)
        if apply and selection is None:
            keys.discard("credentials")
        if keys - archive.keys():
            msg = "Selection contains unknown sections"
            raise InvalidBackupError(msg)
        task_rows = self._task_rows(archive, keys)
        installed = await self.supplement.task_owner_refs() if task_rows else {}
        task_owners = resolve_task_owners(task_rows, installed)
        bundle = await self.repository.export()
        current = configuration_sections(bundle.payload())
        plan = RestorePlan(replacements)
        tables = await self.records.descriptors()
        if apply:
            await self.records.lock(
                [table for key, table in tables.items() if f"records:{key}" in keys]
            )

        admins, fixed = await self._archive_identities(actor, archive, tables)
        installed_settings = (
            await self.supplement.read("settings", lock=apply)
            if {"settings", "records:Task"} & keys
            else {}
        )
        root_sources = {
            owner: task
            for token, row in task_rows.get("collaboration", {}).items()
            if token.startswith("mp_crm_task_root/")
            and isinstance(owner := row.get("record_id"), str)
            and isinstance(task := row.get("task_id"), str)
        }
        identities = await plan_archive_rows(
            self.records,
            tables,
            archive,
            keys,
            task_owners.normalize(task_rows.get("settings", {}))
            if {"settings", "records:Task"} & keys
            else {},
            installed_settings,
            fixed,
            admins,
            root_sources,
            await self.supplement.crm_root_refs() if root_sources else {},
        )
        plan.duplicates = identities.duplicates
        plan.service_records = identities.service_records

        for section in sorted(keys):
            payload = archive[section]
            if section not in SECTIONS and not section.startswith("records:"):
                plan.add_schema(section, current.get(section), payload)
                continue
            entity = section[8:]
            existing = (
                installed_settings
                if section == "settings"
                else await self.supplement.read(section, lock=apply)
                if section in SECTIONS
                else identities.installed.get(entity, {})
            )
            incoming = (
                identities.settings
                if section == "settings"
                else task_owners.normalize(task_rows[section])
                if section == "collaboration"
                else identities.records[entity]
                if section.startswith("records:")
                else rows_in(payload)
            )
            schema: Row = {}
            if section.startswith("records:"):
                source = archive.get(
                    "entity:" + entity, current.get("entity:" + entity, b"{}")
                )
                schema = json_object(source)
            if section != "settings":
                incoming = mapped_rows(
                    incoming,
                    section,
                    identities.aliases,
                    discovery=selection is None and not apply,
                )
            field_defs = cast("dict[str, Row]", schema.get("fields", {}))
            plan.add_rows(
                section,
                incoming,
                existing,
                field_defs,
                (fields or {}).get(section),
                str(schema.get("titleField", "")),
            )
            if section.startswith("records:"):
                plan.sections[-1]["dependencies"] = relation_dependencies(
                    incoming, schema
                )
        await self._finish_plan(
            actor, bundle, tables, plan, apply=apply, selection=selection
        )
        return plan.report()

    async def _label_account_conflicts(
        self, conflicts: list[Row], users: BackupRecordTable
    ) -> None:
        rows: dict[UUID, list[Row]] = {}
        for conflict in conflicts:
            table, _, identity = str(conflict["item"]).partition("/")
            if table not in {"auth_credential", "mp_user_preference"}:
                continue
            # A conflicting token also exists in the destination's exported rows.
            rows.setdefault(UUID(str(loads(identity)[0])), []).append(conflict)
        table = users.records
        if "email" not in table.c:
            return
        for batch in batched(rows, 1000, strict=False):
            accounts = await self.records.uow.session.execute(
                select(table.c.record_id, table.c.email).where(
                    table.c.record_id.in_(batch)
                )
            )
            for identity, email in accounts:
                for conflict in rows[identity]:
                    conflict["title"] = email

    @staticmethod
    def _task_rows(
        archive: dict[str, bytes], selected: set[str]
    ) -> dict[str, dict[str, Row]]:
        rows: dict[str, dict[str, Row]] = {}
        if selected & TASK_SECTIONS or "records:Task" in selected:
            for section in archive.keys() & TASK_SECTIONS:
                try:
                    rows[section] = rows_in(archive[section])
                except InvalidBackupError:
                    if section in selected:
                        raise
        return rows

    async def _finish_plan(  # noqa: PLR0913 - explicit archive validation phase.
        self,
        actor: UUID,
        bundle: ConfigurationBundle,
        tables: dict[str, BackupRecordTable],
        plan: RestorePlan,
        *,
        apply: bool,
        selection: list[str] | None,
    ) -> None:
        if not apply and (users := tables.get("User")):
            await self._label_account_conflicts(plan.conflicts, users)
        # Discovery reports choices. Only a selected plan has a resulting model.
        if not apply and selection is None:
            return
        await self._check_selection(bundle, tables, plan)
        if apply:
            plan.require_complete()
            await self._apply(actor, bundle, plan)
        elif not plan.issues:
            await self._publish_schema(
                actor,
                bundle,
                _authored_backup_sections(plan),
                plan.extras.get("workflows", {}),
                apply=False,
            )

    async def _check_selection(
        self,
        bundle: ConfigurationBundle,
        tables: dict[str, BackupRecordTable],
        plan: RestorePlan,
    ) -> None:
        sections = _authored_backup_sections(plan)
        installed_tables = tables
        candidate = (
            ConfigurationBundle.parse(
                merge_configuration(bundle.payload(), sections),
                previous=bundle.definitions,
            )
            if sections
            else bundle
        )
        definitions = candidate.definitions
        if sections:
            previous = {item.key: item for item in bundle.definitions}
            definitions = CalculationCatalogue(
                with_polymorphic_inverses(definitions, previous)
            ).definitions
            tables = record_tables(definitions)
        validate_backup_permissions(plan.extras.get("access", {}), definitions)
        await self.supplement.validate_task_dependencies(
            plan.extras.get("settings", {}) | plan.extras.get("collaboration", {}),
            {item.key for item in definitions},
        )
        selected: dict[str, set[str]] = {}
        references: dict[str, dict[str, set[tuple[str, str]]]] = {}
        invalid: dict[str, set[str]] = {}
        lookup: set[str] = set()
        retained = {
            owner
            for token, row in plan.extras.get("settings", {}).items()
            if token.startswith("mp_field_retirement/")
            and isinstance(owner := row.get("object_key"), str)
        }
        for key, rows in plan.records.items():
            if key not in tables:
                plan.issues.append(
                    {"section": f"records:{key}", "code": "missingObject"}
                )
                continue
            references[key], invalid[key] = {}, set()
            descriptor = tables[key]
            columns = (
                set(installed_tables[key].records.c.keys())
                if key in installed_tables
                and f"entity:{key}" not in sections
                and key not in retained
                else None
            )
            for identity, row in rows.items():
                selected.setdefault(identity, set()).add(key)
                lookup.add(identity)
                targets = descriptor.targets(row)
                if targets is None or (
                    columns is not None and set(cast("Row", row["values"])) != columns
                ):
                    invalid[key].add(identity)
                else:
                    references[key][identity] = targets
                    lookup.update(target for target, _ in targets)

        installed = await self.records.existing_record_objects(lookup)
        for key, records in references.items():
            plan.issues.extend(
                _record_selection_issues(
                    key, records, invalid[key], selected, installed
                )
            )

    async def _archive_identities(
        self,
        actor: UUID,
        archive: dict[str, bytes],
        tables: dict[str, BackupRecordTable],
    ) -> tuple[set[str], dict[str, str]]:
        users = rows_in(archive["records:User"]) if "records:User" in archive else {}
        validate_records(users)
        admins = archived_human_administrators(users)
        target = str(actor)
        if target in users and target not in admins:
            msg = "The archive conflicts with the destination administrator identity"
            raise InvalidBackupError(msg)
        roles: dict[str, str] = {}
        if "records:Role" in archive and (table := tables.get("Role")):
            incoming = rows_in(archive["records:Role"])
            validate_records(incoming)
            roles = system_role_mapping(incoming, await self.records.read(table))
        system = {
            key
            for key, row in users.items()
            if cast("Row", row["values"]).get("accountType") == "system"
        }
        flagged = {
            key
            for key, row in users.items()
            if cast("Row", row["values"]).get("isSystemAdministrator") is True
        }
        if flagged - admins - system:
            msg = (
                "Only human and system accounts can carry the system administrator flag"
            )
            raise InvalidBackupError(msg)
        fixed = {str(section): str(section) for section in FACTORY_RESOURCE_SECTIONS}
        if "records:ResourceSection" in archive:
            self._validate_factory_resource_sections(archive["records:ResourceSection"])
        fixed.update(roles)
        fixed.update(dict.fromkeys(admins, target))
        fixed.update({key: str(SYSTEM_USER_ID) for key in system})
        return admins | system, fixed

    @staticmethod
    def _validate_factory_resource_sections(payload: bytes) -> None:
        sections = rows_in(payload)
        validate_records(sections)
        for identity, (kind, _) in FACTORY_RESOURCE_SECTIONS.items():
            if (row := sections.get(str(identity))) and cast("Row", row["values"]).get(
                "kind"
            ) != kind:
                msg = "The archive changes the kind of a factory resource section"
                raise InvalidBackupError(msg)

    async def _apply(
        self, actor: UUID, bundle: ConfigurationBundle, plan: RestorePlan
    ) -> None:
        changes, extras = plan.records, plan.extras
        selected_schema = _authored_backup_sections(plan)
        tables = await self.records.descriptors()
        workflow_rows = extras.get("workflows", {})
        if selected_schema or workflow_rows:
            await self._publish_schema(actor, bundle, selected_schema, workflow_rows)
            tables = await self.records.descriptors()
        settings = extras.get("settings", {})
        if any(key.startswith("mp_field_retirement/") for key in settings):
            await self._restore_retained(actor, settings)
            tables = await self.records.descriptors()
        for key, rows in changes.items():
            if key not in tables:
                msg = f"Select the object definition before restoring records: {key}"
                raise InvalidBackupError(msg)
            await self.records.write_values(tables[key], rows)
        for key, rows in changes.items():
            await self.records.write_edges(tables[key], rows)
        await self.supplement.write_sections(
            {
                section: rows
                for section, rows in extras.items()
                if section != "workflows"
            }
        )
        if any(extras.values()) or any(changes.values()) or selected_schema:
            await bump_revisions(self.records.uow.session, CACHE_DOMAINS)
        if extras.get("access") or any(
            changes.get(key) for key in ("User", "Group", "Role")
        ):
            await self.access.advance_revision()

    async def _restore_retained(self, actor: UUID, settings: dict[str, Row]) -> None:
        session = self.records.uow.session
        if self.publisher_role:
            await session.execute(
                text("SELECT set_config('role', :role, true)"),
                {"role": self.publisher_role},
            )
        await restore_retained_columns(session, self.repository, actor, settings)
        if self.publisher_role:
            await session.execute(text("RESET ROLE"))

    async def _stage_workflows(self, rows: dict[str, Row]) -> None:
        if not rows:
            return
        session = self.records.uow.session
        if self.publisher_role:
            # Supplemental writes use the dedicated restore login's grants.
            await session.execute(text("RESET ROLE"))
        await self.supplement.write("workflows", rows)
        if self.publisher_role:
            await session.execute(
                text("SELECT set_config('role', :role, true)"),
                {"role": self.publisher_role},
            )

    async def _publish_schema(
        self,
        actor: UUID,
        bundle: ConfigurationBundle,
        sections: dict[str, bytes],
        workflow_rows: dict[str, Row],
        *,
        apply: bool = True,
    ) -> None:
        if not (sections or workflow_rows):
            return
        candidate = merge_configuration(bundle.payload(), sections)
        session = self.records.uow.session
        restore = await prepare_workflow_restore(
            session,
            sections,
            workflow_rows,
            partial(self._stage_workflows, workflow_rows),
        )
        if apply and self.publisher_role:
            # DDL must remain owned by the established publication principal.
            await self.records.uow.session.execute(
                text("SELECT set_config('role', :role, true)"),
                {"role": self.publisher_role},
            )
        entity_fields = {
            (str(item["key"]), field)
            for item in cast("list[dict[str, object]]", candidate["entities"])
            for field in cast("dict[str, object]", item.get("fields", {}))
            if item.get("serviceManaged")
            and field
            not in {
                f.key
                for definition in bundle.definitions
                if definition.key == item["key"]
                for f in definition.fields
            }
        }
        added_fields = frozenset(entity_fields)
        token = workflow_restore_publication.set(restore)
        try:
            preview = await self.configuration.preview(
                actor, candidate, added_fields=added_fields
            )
            if apply:
                await self.configuration.publish(
                    actor,
                    candidate,
                    expected_revision=str(preview["baseRevision"]),
                    expected_source_digest=str(preview["sourceDigest"]),
                    added_fields=added_fields,
                )
        finally:
            workflow_restore_publication.reset(token)
        if apply and self.publisher_role:
            await session.execute(text("RESET ROLE"))
