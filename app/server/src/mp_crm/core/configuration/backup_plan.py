"""Decisions shared by backup preview and commit."""

import json
from dataclasses import dataclass, field
from typing import cast

from mp_crm.core.configuration.backup_archive import (
    BackupDependencyError,
    InvalidBackupError,
    dependency_issue,
)
from mp_crm.core.configuration.backup_projection import (
    DocumentReference,
    Row,
    choose_fields,
)
from mp_crm.core.configuration.backup_resources import pack_json, revision
from mp_crm.core.contracts.value_shapes import is_string_object
from mp_crm.presentation.preference_scopes import effective_preferences
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.generated_values import (
    merge_number_counter_state,
    number_counter_state,
)


def json_object(payload: bytes) -> Row:
    try:
        value = json.loads(payload)
    except (ValueError, RecursionError) as exc:
        msg = "Invalid backup section JSON"
        raise InvalidBackupError(msg) from exc
    if not is_string_object(value):
        msg = "Backup section must contain an object"
        raise InvalidBackupError(msg)
    return value


def rows_in(payload: bytes) -> dict[str, Row]:
    rows = json_object(payload)
    if not all(is_string_object(row) for row in rows.values()):
        msg = "Invalid row in backup section"
        raise InvalidBackupError(msg)
    return cast("dict[str, Row]", rows)


def record_fields(schema: Row) -> dict[str, Row]:
    fields = schema.get("fields", {})
    if not is_string_object(fields) or not all(
        is_string_object(spec) for spec in fields.values()
    ):
        msg = "Invalid field definitions in archive object"
        raise InvalidBackupError(msg)
    return cast("dict[str, Row]", fields)


def required_record_fields(fields: dict[str, Row]) -> set[str]:
    return {
        key
        for key, spec in fields.items()
        if spec.get("required") or spec.get("calculation")
    }


@dataclass
class RestorePlan:
    replacements: dict[str, str]
    duplicates: set[str] = field(default_factory=set[str])
    archive_ids: dict[str, str] = field(default_factory=dict[str, str])
    service_records: set[str] = field(default_factory=set[str])
    sections: list[Row] = field(default_factory=list[Row])
    conflicts: list[Row] = field(default_factory=list[Row])
    issues: list[Row] = field(default_factory=list[Row])
    document_refs: dict[tuple[str, str], list[DocumentReference]] = field(
        default_factory=dict[tuple[str, str], list[DocumentReference]]
    )
    installed_records: dict[str, dict[str, Row]] = field(
        default_factory=dict[str, dict[str, Row]]
    )
    schema: dict[str, bytes] = field(default_factory=dict[str, bytes])
    number_counter_sources: dict[str, set[str]] = field(
        default_factory=dict[str, set[str]]
    )
    extras: dict[str, dict[str, Row]] = field(default_factory=dict[str, dict[str, Row]])
    records: dict[str, dict[str, Row]] = field(
        default_factory=dict[str, dict[str, Row]]
    )
    expression_values: set[tuple[str, str]] = field(
        default_factory=set[tuple[str, str]]
    )

    def accept(self, section: str, item: str, old: bytes | None, new: bytes) -> bool:
        if old is None:
            return True
        duplicate = item in self.duplicates
        if (
            old == new
            and not duplicate
            and not self._service_replacement(section, item)
        ):
            return False
        token = f"{section}/{item}"
        digest = revision(old)
        conflict: Row = {
            "section": section,
            "item": item,
            "token": token,
            "revision": digest,
        }
        if duplicate:
            conflict["duplicate"] = True
        self.conflicts.append(conflict)
        return self.replacements.get(token) == digest

    def _service_replacement(self, section: str, item: str) -> bool:
        if section == "settings":
            return item.partition("/")[0] in {
                "mp_phone_defaults",
                "mp_task_type_catalog",
                "mp_task_board_list",
            }
        if section.startswith("records:"):
            return item in self.service_records
        return section in {
            "catalogs",
            "instancePreferences",
            "navigation",
            "translations",
        } or section.startswith(("entity:", "layout:", "pipeline:"))

    def add_schema(self, key: str, old: bytes | None, payload: bytes) -> None:
        previous_conflicts = len(self.conflicts)
        if self.accept(key, "", old, payload):
            self.schema[key] = payload
        if (
            key == "instancePreferences"
            and old is not None
            and len(self.conflicts) > previous_conflicts
        ):
            self.conflicts[-1]["fields"] = _changed_preference_fields(old, payload)
        accepted = key in self.schema
        self.sections.append(
            {
                "key": key,
                "count": 1,
                "created": int(accepted and old is None),
                "updated": int(accepted and old is not None),
                "kept": int(not accepted),
            }
        )

    def add_rows(  # noqa: PLR0913 - source, destination and field selection.
        self,
        section: str,
        incoming: dict[str, Row],
        existing: dict[str, Row],
        field_defs: dict[str, Row],
        selected: list[str] | None,
        title_field: str = "",
        preserved: int = 0,
    ) -> None:
        required = required_record_fields(field_defs)
        if selected is not None:
            chosen = set(selected)
            issues = self._field_selection_issues(section, field_defs, required, chosen)
            self.issues.extend(issues)
            if not issues:
                incoming = {
                    key: choose_fields(row, existing.get(key), chosen, field_defs)
                    for key, row in incoming.items()
                }
        first_conflict = len(self.conflicts)
        changed = {
            key: row
            for key, row in incoming.items()
            if self.accept(
                section,
                key,
                pack_json(existing[key]) if key in existing else None,
                pack_json(_comparison_row(section, key, row, existing.get(key))),
            )
        }
        if section == "counters":
            self.number_counter_sources = _number_counter_sources(incoming)
        if section == "collaboration":
            self.issues.extend(_changed_contribution_owners(changed, existing))
        conflicts = self.conflicts[first_conflict:]
        if section.startswith("records:"):
            owner = section[8:]
            self.records[owner] = changed
            self._select_expression_values(
                owner, incoming, existing, changed, field_defs, selected
            )
            self._record_conflicts(conflicts, incoming, existing, changed, title_field)
        else:
            self.extras[section] = changed
            self._extra_conflicts(section, conflicts, incoming, existing)
        self.sections.append(
            {
                "key": section,
                "count": len(incoming) + preserved,
                "created": len(changed.keys() - existing.keys()),
                "updated": len(changed.keys() & existing.keys()),
                "kept": len(incoming) - len(changed) + preserved,
                "fields": list(field_defs),
                "required": sorted(required),
            }
        )

    def _select_expression_values(  # noqa: PLR0913 - explicit restore value selection.
        self,
        owner: str,
        incoming: dict[str, Row],
        existing: dict[str, Row],
        changed: dict[str, Row],
        fields: dict[str, Row],
        selected: list[str] | None,
    ) -> None:
        keys = {
            key
            for key, spec in fields.items()
            if spec.get("type") == "expression"
            and (selected is None or key in selected)
        }
        if not keys:
            return
        absent = object()
        for identity, row in incoming.items():
            values = cast("Row", row["values"])
            before = cast("Row", existing.get(identity, {}).get("values", {}))
            self.expression_values.update(
                (identity, f"{owner}.{key}")
                for key in keys
                if key in values
                and (identity in changed or values[key] == before.get(key, absent))
            )

    def describe_record_schema(
        self, owner: str, schema: Row, offered: bytes | None, dependencies: list[str]
    ) -> None:
        report = self.sections[-1]
        report["dependencies"] = dependencies
        if schema:
            report["schemaSource"] = (
                "archive" if f"entity:{owner}" in self.schema else "destination"
            )
        if offered is not None:
            # Discovery supplies both choices before any replacement is approved.
            fields = record_fields(json_object(offered))
            report["archiveFields"] = list(fields)
            report["archiveRequired"] = sorted(required_record_fields(fields))

    def _field_selection_issues(
        self, section: str, fields: dict[str, Row], required: set[str], chosen: set[str]
    ) -> list[Row]:
        owner = section.removeprefix("records:")
        source = "archive" if f"entity:{owner}" in self.schema else "destination"
        return [
            dependency_issue(
                section=section,
                entity=owner,
                identity=None,
                field=key,
                reference=key,
                expected="field",
                reason=reason,
            )
            | {"schemaSource": source}
            for reason, keys in (
                ("unknownSelectedField", chosen - fields.keys()),
                ("missingRequiredField", required - chosen),
            )
            for key in sorted(keys)
        ]

    def _record_conflicts(
        self,
        conflicts: list[Row],
        incoming: dict[str, Row],
        existing: dict[str, Row],
        changed: dict[str, Row],
        title_field: str,
    ) -> None:
        for conflict in conflicts:
            key = str(conflict["item"])
            before, after = existing[key], incoming[key]
            values = cast("Row", after["values"])
            conflict["title"] = str(values.get(title_field) or "")
            conflict["fields"] = sorted(
                {
                    name
                    for group in ("values", "relations")
                    for name, value in cast("Row", after[group]).items()
                    if cast("Row", before[group]).get(name) != value
                }
                | {
                    name
                    for name in cast("Row", before["relations"])
                    if name not in cast("Row", after["relations"])
                }
            )
            if key in self.duplicates and key in changed:
                changed[key] = after | {"identity": before["identity"]}

    @staticmethod
    def _extra_conflicts(
        section: str,
        conflicts: list[Row],
        incoming: dict[str, Row],
        existing: dict[str, Row],
    ) -> None:
        if section == "settings":
            for conflict in conflicts:
                item = str(conflict["item"])
                if item.startswith("mp_task_board/") and is_string_object(
                    definition := incoming[item].get("definition")
                ):
                    conflict["title"] = definition.get("name")
        if section == "preferences":
            for conflict in conflicts:
                key = str(conflict["item"])
                if key.startswith("mp_user_preference/"):
                    conflict["fields"] = _changed_preference_fields(
                        str(existing[key].get("values_json")).encode(),
                        str(incoming[key].get("values_json")).encode(),
                        personal=True,
                    )
                elif key.startswith("mp_filter_preset/") and isinstance(
                    name := incoming[key].get("name"), str
                ):
                    conflict["title"] = name

    def require_complete(self) -> None:
        if unresolved := [
            issue for issue in self.issues if issue["code"] == "dependency"
        ]:
            raise BackupDependencyError(unresolved)
        if self.issues:
            issue = self.issues[0]
            message = (
                f"Incomplete backup selection: {issue['section']} ({issue['code']})"
            )
            raise InvalidBackupError(message)

    def report(self) -> Row:
        return {
            "sections": self.sections,
            "conflicts": self.conflicts,
            "issues": self.issues,
            "skippedConflicts": sum(
                self.replacements.get(str(row["token"])) != row["revision"]
                for row in self.conflicts
            ),
            "changedRecords": sum(map(len, self.records.values())),
        }


def _changed_contribution_owners(
    changed: dict[str, Row], existing: dict[str, Row]
) -> list[Row]:
    # Comment replies and file bindings can survive outside the selection.
    # Updating their target UUID must preserve the record/field access scope.
    issues: list[Row] = []
    for key in changed.keys() & existing.keys():
        table = key.partition("/")[0]
        if table not in {"mp_record_comment", "mp_attachment"}:
            continue
        before, after = existing[key], changed[key]
        for column in ("object_id", "record_id", "field_key"):
            if before.get(column) == after.get(column):
                continue
            if (
                table == "mp_attachment"
                and column == "record_id"
                and before.get(column) is None
                and before.get("author_id") == after.get("author_id")
            ):
                # The ordinary upload lifecycle permits binding a staged file.
                continue
            issues.append(
                dependency_issue(
                    section="collaboration",
                    entity=table,
                    identity=after.get("id"),
                    field=column,
                    reference=after.get(column),
                    expected="contributionOwner",
                    reason="ownerChanged",
                )
            )
    return issues


def _comparison_row(section: str, key: str, incoming: Row, existing: Row | None) -> Row:
    if (
        section == "preferences"
        and key.startswith("mp_user_preference/")
        and existing is not None
        and type(version := incoming.get("version")) is int
        and version > 0
        and "updated_at" in incoming
    ):
        return incoming | {
            "version": existing["version"],
            "updated_at": existing["updated_at"],
        }
    if section == "counters" and existing is not None:
        return _compare_record_counters(incoming, existing)
    if section != "workflows" or existing is None:
        return incoming
    table = key.partition("/")[0]
    counters = {
        "mp_workflow": ("revision", "activation_generation"),
        "mp_workflow_action": ("revision",),
    }.get(table, ())
    # Restoring over local state can advance these monotonic counters. A repeat
    # restore is a no-op if the portable state is already installed.
    result = incoming.copy()
    for counter in counters:
        source, target = incoming.get(counter), existing.get(counter)
        if type(source) is int and type(target) is int:
            result[counter] = max(source, target)
    return result


def _compare_record_counters(incoming: Row, existing: Row) -> Row:
    current_generated = existing.get("generated", {})
    incoming_generated = incoming.get("generated", {})
    source_count, destination_count = incoming.get("count"), existing.get("count")
    if (
        not is_string_object(current_generated)
        or not is_string_object(incoming_generated)
        or type(source_count) is not int
        or source_count < 0
        or type(destination_count) is not int
    ):
        return incoming
    generated = current_generated | incoming_generated
    for key in current_generated.keys() & incoming_generated.keys():
        installed = number_counter_state(current_generated[key])
        source = number_counter_state(incoming_generated[key])
        if installed is not None and source is not None:
            generated[key] = merge_number_counter_state(source, installed)
    result: Row = {"count": max(source_count, destination_count)}
    if generated:
        result["generated"] = generated
    return result


def _number_counter_sources(incoming: dict[str, Row]) -> dict[str, set[str]]:
    return {
        key: {
            field
            for field, raw in values.items()
            if number_counter_state(raw) is not None
        }
        for key, row in incoming.items()
        if is_string_object(values := row.get("generated"))
    }


def _changed_preference_fields(
    before: bytes, after: bytes, *, personal: bool = False
) -> list[str]:
    try:
        previous, incoming = json_object(before), json_object(after)
        if personal:
            previous = effective_preferences(previous, {})
            incoming = effective_preferences(incoming, {})
    except InvalidBackupError, ValueValidationError:
        return []
    return sorted(
        key
        for key in previous.keys() | incoming.keys()
        if key not in previous or key not in incoming or previous[key] != incoming[key]
    )
