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
    archive_uuid,
    decode_archive_with_identities,
    dependency_issue,
    encode_archive,
)
from mp_crm.core.configuration.backup_board_identity import changes_board_catalogue
from mp_crm.core.configuration.backup_document_refs import (
    DocumentReferences,
    relation_field_targets,
)
from mp_crm.core.configuration.backup_feed import normalize_feed_fields
from mp_crm.core.configuration.backup_plan import (
    RestorePlan,
    json_object,
    record_fields,
    rows_in,
)
from mp_crm.core.configuration.backup_projection import (
    DocumentRecordReference,
    archived_human_administrators,
    mapped_rows,
    relation_dependencies,
    system_role_mapping,
    validate_records,
)
from mp_crm.core.configuration.backup_resources import (
    catalog_dependencies,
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
from mp_crm.orm.configuration.backup_dependencies import (
    validate_supplement_dependencies,
)
from mp_crm.orm.configuration.backup_identity_plan import (
    BackupIdentityPlan,
    InstallationIdentities,
    plan_archive_rows,
    plan_feed_sequences,
)
from mp_crm.orm.configuration.backup_permissions import validate_backup_permissions
from mp_crm.orm.configuration.backup_records import (
    BackupRecordStore,
    BackupRecordTable,
    Row,
    record_tables,
    validate_record_selection,
)
from mp_crm.orm.configuration.backup_supplement import SECTIONS, BackupSupplement
from mp_crm.orm.configuration.backup_unique import unique_record_issues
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
                sections[key] = pack_json(await self._read_section(key))
            elif key.startswith("records:") and (table := tables.get(key[8:])):
                sections[key] = pack_json(await self.records.read(table))
            else:
                msg = f"Unknown backup section {key}"
                raise InvalidBackupError(msg)
        hints: dict[str, str] = {}
        if sections:
            # References can outlive the selected User and Role record sections.
            # Only installation identities are described, never account profiles.
            hints.update(
                {
                    str(account.id): "user:administrator"
                    for account in await self.accounts.get_administrators()
                }
            )
            hints[str(SYSTEM_USER_ID)] = "user:system"
            if role := tables.get("Role"):
                roles = role.records
                rows = await self.records.uow.session.execute(
                    select(roles.c.record_id, roles.c.systemKey).where(
                        roles.c.systemKey.is_not(None)
                    )
                )
                hints.update(
                    {
                        str(identity): "role:" + system_key
                        for identity, system_key in rows
                    }
                )
        return encode_archive(sections, identity_hints=hints)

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
        archive, hints = decode_archive_with_identities(content)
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

        installation = await self._archive_identities(archive, tables, hints)
        installed_settings = (
            await self.supplement.read("settings", lock=apply)
            if "settings" in task_rows or "records:Task" in task_rows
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
            task_owners.normalize(task_rows.get("settings", {})),
            installed_settings,
            installation,
            root_sources,
            await self.supplement.crm_root_refs() if root_sources else {},
        )
        plan.installed_records = identities.installed
        plan.archive_ids = {
            local: source for source, local in identities.aliases.items()
        }
        plan.duplicates = identities.duplicates
        plan.service_records = identities.service_records

        docs, data_keys = self._plan_documents(
            plan, bundle, identities, archive, keys, current
        )
        discovery = selection is None and not apply
        for section in sorted(data_keys):
            payload = archive[section]
            entity = section[8:]
            existing = (
                installed_settings
                if section == "settings"
                else await self._read_section(section, lock=apply)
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
                source = plan.schema.get(
                    "entity:" + entity, current.get("entity:" + entity, b"{}")
                )
                schema = json_object(source)
            if section != "settings":
                incoming = mapped_rows(
                    incoming,
                    section,
                    identities.aliases,
                    discovery=discovery,
                )
            if section == "collaboration":
                normalize_feed_fields(
                    incoming, (await self.supplement.metadata_refs()).fields
                )
                incoming = plan_feed_sequences(incoming, existing)
            self._project_documents(docs, plan, section, incoming)
            field_defs = record_fields(schema)
            plan.add_rows(
                section,
                incoming,
                existing,
                field_defs,
                (fields or {}).get(section) if schema else None,
                str(schema.get("titleField", "")),
                preserved=len(
                    installation.protected_users.intersection(rows_in(payload))
                )
                if entity == "User"
                else 0,
            )
            if section.startswith("records:"):
                plan.describe_record_schema(
                    entity,
                    schema,
                    archive.get(f"entity:{entity}") if discovery else None,
                    relation_dependencies(incoming, schema),
                )
        await self._finish_plan(
            actor, bundle, tables, plan, apply=apply, selection=selection
        )
        return plan.report() | {"excludedSections": sorted(archive.keys() - keys)}

    @staticmethod
    def _project_documents(
        docs: DocumentReferences,
        plan: RestorePlan,
        section: str,
        incoming: dict[str, Row],
    ) -> None:
        if section not in {"settings", "preferences", "workflows"}:
            return
        for token, document in incoming.items():
            incoming[token] = docs.supplemental(token, document)
            if docs.required:
                plan.document_refs[section, token] = docs.required
                docs.required = []

    @staticmethod
    def _plan_documents(  # noqa: PLR0913 - accepted sections and operation identity spaces.
        plan: RestorePlan,
        bundle: ConfigurationBundle,
        identities: BackupIdentityPlan,
        archive: dict[str, bytes],
        keys: set[str],
        current: dict[str, bytes],
    ) -> tuple[DocumentReferences, set[str]]:
        schemas = {
            key
            for key in keys
            if key not in SECTIONS and not key.startswith("records:")
        }
        drafts = {
            key
            for key in schemas
            if key.startswith(("workflowDraft:", "pipeline:", "layout:"))
            or key == "instancePreferences"
        }
        for section in sorted(schemas - drafts):
            plan.add_schema(section, current.get(section), archive[section])

        effective = merge_configuration(bundle.payload(), plan.schema)
        docs = DocumentReferences(
            identities.aliases,
            identities.boards,
            relation_field_targets(cast("list[Row]", effective["entities"])),
        )
        for section in sorted(drafts):
            row = json_object(archive[section])
            docs.configuration(section, row)
            plan.add_schema(section, current.get(section), pack_json(row))
            if section in plan.schema:
                plan.document_refs[section, section.partition(":")[2] or section] = (
                    docs.required
                )
            docs.required = []

        return docs, keys - schemas

    async def _read_section(
        self, section: str, *, lock: bool = False
    ) -> dict[str, Row]:
        rows = await self.supplement.read(section, lock=lock)
        if section == "workflows":
            # Compare and export the same logical relation selection, including
            # installed versions originally published with a local registry ID.
            portable = DocumentReferences({}, {}, {})
            rows = {
                token: portable.supplemental(token, row) for token, row in rows.items()
            }
        return rows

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
        if selected & TASK_SECTIONS or (
            "records:Task" in archive
            and any(key.startswith("records:") for key in selected)
        ):
            for section in archive.keys() & (TASK_SECTIONS | {"records:Task"}):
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
        # A stale explicit field list cannot produce projected record values.
        # Return the effective field choices so the operator can review them.
        if any(
            issue.get("reason") in {"unknownSelectedField", "missingRequiredField"}
            for issue in plan.issues
        ):
            if apply:
                plan.require_complete()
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
        full_schema = merge_configuration(bundle.payload(), sections)
        if issues := catalog_dependencies(full_schema):
            plan.issues.extend(issues)
            return
        candidate = (
            ConfigurationBundle.parse(
                full_schema,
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
        board_changes = changes_board_catalogue(plan.extras.get("settings", {}))
        workflow_rows = plan.extras.get("workflows", {})
        board_workflows = (
            await prepare_workflow_restore(
                self.records.uow.session,
                sections,
                workflow_rows,
                partial(self._stage_workflows, workflow_rows),
            )
            if board_changes and (sections or workflow_rows)
            else None
        )
        await self.supplement.validate_task_dependencies(
            plan.extras.get("settings", {}) | plan.extras.get("collaboration", {}),
            definitions,
            board_workflows.hook_objects if board_workflows else {},
            tasks=plan.records.get("Task", {}),
        )
        selected = await validate_record_selection(
            self.records, plan, tables, installed_tables, sections
        )

        plan.issues.extend(
            await unique_record_issues(self.records, plan, tables, installed_tables)
        )
        await validate_supplement_dependencies(self.supplement, plan, definitions)
        await self._validate_document_refs(plan, selected)

    async def _validate_document_refs(
        self, plan: RestorePlan, selected: dict[str, set[str]]
    ) -> None:
        accepted = {
            (section, token): [
                ref for ref in refs if isinstance(ref, DocumentRecordReference)
            ]
            for (section, token), refs in plan.document_refs.items()
            if section in plan.schema or token in plan.extras.get(section, {})
        }
        local = await self.records.existing_record_objects(
            {
                ref.destination
                for refs in accepted.values()
                for ref in refs
                if archive_uuid(ref.destination)
            }
        )
        for (section, token), refs in accepted.items():
            for field, source, target, expected in refs:
                actual = (
                    {local[target]} if target in local else selected.get(target, set())
                )
                if not actual or (expected is not None and actual != {expected}):
                    entity, _, raw = token.partition("/")
                    identity = loads(raw)[0] if raw else token
                    plan.issues.append(
                        dependency_issue(
                            section=section,
                            entity=entity if raw else section.partition(":")[0],
                            identity=identity,
                            field=field,
                            reference=source,
                            expected="record",
                            reason="missingTarget"
                            if archive_uuid(source)
                            else "invalidReference",
                        )
                    )

    async def _archive_identities(
        self,
        archive: dict[str, bytes],
        tables: dict[str, BackupRecordTable],
        hints: dict[str, str],
    ) -> InstallationIdentities:
        users = rows_in(archive["records:User"]) if "records:User" in archive else {}
        validate_records(users)
        admins = archived_human_administrators(users)
        hinted_admins = {
            key for key, value in hints.items() if value == "user:administrator"
        }
        hinted_system = {key for key, value in hints.items() if value == "user:system"}
        if (hinted_admins & users.keys()) - admins:
            msg = "Archive administrator hints disagree with user records"
            raise InvalidBackupError(msg)
        admins |= hinted_admins
        destination = await self.accounts.get_administrators()
        if len(destination) != 1:
            msg = "Restore requires exactly one destination human administrator"
            raise InvalidBackupError(msg)
        target = str(destination[0].id)
        if target in users and target not in admins:
            msg = "The archive conflicts with the destination administrator identity"
            raise InvalidBackupError(msg)
        roles = await self._system_roles(archive, tables, hints)
        system = {
            key
            for key, row in users.items()
            if cast("Row", row["values"]).get("accountType") == "system"
        }
        if (hinted_system & users.keys()) - system:
            msg = "Archive system account hints disagree with user records"
            raise InvalidBackupError(msg)
        stable_system = str(SYSTEM_USER_ID)
        if stable_system in users and stable_system not in system:
            msg = "Archive reuses the internal system identity for a different account"
            raise InvalidBackupError(msg)
        system |= hinted_system | {stable_system}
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
        reserved_roles = roles.keys() | {
            key for key, hint in hints.items() if hint.startswith("role:")
        }
        if (
            admins & system
            or (admins | system) & reserved_roles
            or fixed.keys() & (admins | system | reserved_roles)
        ):
            msg = "Archive assigns incompatible contracts to one installation identity"
            raise InvalidBackupError(msg)
        objects = (
            dict.fromkeys(fixed, "ResourceSection")
            | dict.fromkeys(reserved_roles, "Role")
            | dict.fromkeys(admins | system, "User")
        )
        fixed.update(roles)
        fixed.update(dict.fromkeys(admins, target))
        fixed.update({key: str(SYSTEM_USER_ID) for key in system})
        return InstallationIdentities(fixed, objects, admins | system)

    async def _system_roles(
        self,
        archive: dict[str, bytes],
        tables: dict[str, BackupRecordTable],
        hints: dict[str, str],
    ) -> dict[str, str]:
        roles: dict[str, str] = {}
        role_keys = {
            key: value[5:] for key, value in hints.items() if value.startswith("role:")
        }
        if ("records:Role" in archive or role_keys) and (table := tables.get("Role")):
            incoming = rows_in(archive.get("records:Role", b"{}"))
            validate_records(incoming)
            for key, system_key in role_keys.items():
                if (
                    key in incoming
                    and cast("Row", incoming[key]["values"]).get("systemKey")
                    != system_key
                ):
                    msg = "Archive role hints disagree with role records"
                    raise InvalidBackupError(msg)
                incoming.setdefault(key, {"values": {"systemKey": system_key}})
            roles = system_role_mapping(incoming, await self.records.read(table))
        return roles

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
