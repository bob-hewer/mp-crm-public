"""Check supplemental rows against the accepted schema and projected records."""

from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from itertools import batched
from typing import cast
from uuid import UUID

from pydantic import TypeAdapter, ValidationError
from sqlalchemy import Table, literal, select

from mp_crm.calculations.expression_state import ExpressionState, template_revision
from mp_crm.calculations.expression_template import ExpressionTemplate
from mp_crm.core.collaboration.models import validate_comment_content
from mp_crm.core.configuration.backup_archive import (
    InvalidBackupError,
    dependency_issue,
)
from mp_crm.core.configuration.backup_feed import (
    changes_in,
    feed_record_refs,
    retired_field,
)
from mp_crm.core.configuration.backup_plan import RestorePlan
from mp_crm.core.configuration.backup_projection import (
    DocumentResourceReference,
    Row,
    supplemental_record_references,
)
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.configuration.backup_rich_text import rich_references
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.fields.image import image_files
from mp_crm.orm.collaboration.tables import attachments, comments
from mp_crm.orm.configuration.backup_supplement import (
    BackupSupplement,
    attachment_bytes,
)
from mp_crm.orm.presentation.tables import presets
from mp_crm.records.codec import decode
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.field_catalogue import readable_fields
from mp_crm.records.generated_values import number_counter_state
from mp_crm.records.models import ObjectDefinition
from mp_crm.records.resource_booking import TARGETS
from mp_crm.records.storage import (
    expression_revisions,
    expression_states,
    objects_table,
    task_boards,
)
from mp_crm.security.argon2_password_hasher import supported_password_hash


@dataclass(frozen=True)
class Reference:
    section: str
    table: str
    identity: object
    field: str
    target: object
    owner: tuple[object, object, object] | None = None

    def issue(self, expected: str, reason: str = "missingTarget") -> Row:
        return dependency_issue(
            section=self.section,
            entity=self.table,
            identity=self.identity,
            field=self.field,
            reference=self.target,
            expected=expected,
            reason=reason,
        )


_EXPRESSION_STATE = TypeAdapter(ExpressionState)
_EXPRESSION_TEMPLATE = TypeAdapter(ExpressionTemplate)


def _expression_row_valid(table: str, row: Row, fields: dict[str, set[str]]) -> bool:
    owner, _, key = str(row.get("field_id")).partition(".")
    if key not in fields.get(owner, ()):
        return False
    try:
        if table == expression_revisions.name:
            return (
                template_revision(_EXPRESSION_TEMPLATE.validate_python(row["template"]))
                == row["revision"]
            )
        state = _EXPRESSION_STATE.validate_python(row["state"])
        witnesses = state.witnesses + tuple(
            item for copy in state.copies.values() for item in copy.witnesses
        )
        return all(_uuid(item[1]) is not None for item in witnesses)
    except ValidationError:
        return False


def _missing_expression_states(
    plan: RestorePlan, fields: dict[str, set[str]]
) -> Iterator[Row]:
    states = {
        (row.get("record_id"), row.get("field_id"))
        for token, row in plan.extras.get("collaboration", {}).items()
        if token.startswith(expression_states.name + "/")
    }
    for owner, selected in plan.records.items():
        keys = fields.get(owner, ())
        if not keys:
            continue
        existing = plan.installed_records.get(owner, {})
        for identity, row in selected.items():
            values = cast("Row", row["values"])
            before = cast("Row", existing.get(identity, {}).get("values", {}))
            for key in keys:
                field = f"{owner}.{key}"
                if (
                    values.get(key) is not None
                    and values[key] != before.get(key)
                    and (identity, field) not in states
                ):
                    yield Reference(
                        f"records:{owner}", owner, identity, key, field
                    ).issue("expressionState")
    for identity, field in states - plan.expression_values:
        if isinstance(identity, str) and isinstance(field, str):
            yield Reference(
                "collaboration", expression_states.name, identity, "field_id", field
            ).issue("expressionValue")


def _uuid(value: object) -> UUID | None:
    try:
        result = UUID(str(value))
    except ValueError:
        return None
    return result if str(result) == value else None


def _row_shape(table: Table, row: Row, token: str) -> bool:
    virtual: set[str] = (
        {"content"}
        if table.name == "mp_attachment"
        else {"definition"}
        if table.name == "mp_field_retirement"
        else set()
    )
    storage: set[str] = (
        {"backend", "blob_key"} if table.name == "mp_attachment" else set()
    )
    names = set(table.columns.keys()) - storage
    required = {col.name for col in table.columns if not col.nullable} - storage
    return (
        row.keys() == names | virtual
        and all(row.get(name) is not None for name in required)
        and token
        == table.name
        + "/"
        + pack_json([row.get(c.name) for c in table.primary_key]).decode()
    )


def _contribution_refs(table: str, row: Row) -> Iterator[tuple[str, object, Table]]:
    if table == "mp_record_comment":
        if row.get("reply_to") is not None:
            yield "reply_to", row["reply_to"], comments
        if isinstance(values := row.get("attachments"), list):
            for entry in cast("list[object]", values):
                yield "attachments", entry, attachments
    elif table == "mp_filter_favorite":
        yield "preset_id", row.get("preset_id"), presets


def _row_issues(
    section: str,
    name: str,
    identity: object,
    row: Row,
    object_fields: dict[str, set[str]],
) -> Iterator[Row]:
    if name == "auth_credential" and not supported_password_hash(
        row.get("password_hash")
    ):
        yield Reference(section, name, identity, "credential", None).issue(
            "row", "invalidRow"
        )
    if name == "mp_attachment":
        try:
            attachment_bytes(row)
        except InvalidBackupError:
            yield (
                Reference(section, name, identity, "content", None).issue(
                    "checksum", "checksumMismatch"
                )
            )
    for column in (
        "object_key",
        "object_id",
        "parent_object_id",
        "root_object_id",
    ):
        if (
            isinstance(owner := row.get(column), str)
            and owner not in object_fields
            and name != "access_role_permission"
        ):
            yield (Reference(section, name, identity, column, owner).issue("objectKey"))
    if isinstance(field := row.get("status_field_id"), str):
        owner, _, key = field.partition(".")
        if owner != row.get("object_id") or key not in object_fields.get(owner, set()):
            yield (
                Reference(section, name, identity, "status_field_id", key).issue(
                    "field"
                )
            )


def _feed_issues(row: Row, identity: object, field_keys: set[str]) -> Iterator[Row]:
    for field, change in changes_in(row):
        logical = f"{row.get('object_id')}.{field}"
        reference = str(change["fieldId"])
        if retired_field(reference):
            continue
        if reference == logical:
            if logical in field_keys:
                continue
            reason, target = "missingTarget", field
        elif _uuid(reference) is not None:
            # Matching local registry IDs have already been normalized. The
            # candidate definition cannot authenticate a foreign generation.
            reason, target = "missingSourceFieldIdentity", reference
        else:
            reason, target = "invalidReference", reference
        yield Reference(
            "collaboration",
            "mp_record_feed",
            identity,
            f"changes.{field}.fieldId",
            target,
        ).issue("field", reason)


def _counter_issues(
    rows: dict[str, Row],
    object_fields: dict[str, set[str]],
    number_fields: dict[str, set[str]],
) -> Iterator[Row]:
    for key, row in rows.items():
        ref = Reference("counters", "counter", key, "object_key", key)
        if key not in object_fields:
            yield (ref.issue("objectKey"))
        elif type(value := row.get("count")) is not int or value < 0:
            yield (ref.issue("row", "invalidRow"))
        generated = row.get("generated", {})
        if not is_string_object(generated):
            yield ref.issue("row", "invalidRow")
            continue
        for field_key, state in generated.items():
            field = Reference("counters", "counter", key, "generated", field_key)
            if field_key not in number_fields.get(key, set()):
                yield field.issue("field")
            elif number_counter_state(state) is None:
                yield field.issue("row", "invalidRow")


def _missing_number_counters(
    plan: RestorePlan, number_fields: dict[str, set[str]]
) -> Iterator[Row]:
    declined = {
        str(item["item"])
        for item in plan.conflicts
        if item["section"] == "counters"
        and item["item"] not in plan.extras.get("counters", {})
    }
    for owner, rows in plan.records.items():
        fields = number_fields.get(owner, set())
        if owner not in declined:
            fields = fields - plan.number_counter_sources.get(owner, set())
        for field in sorted(fields):
            if _restores_number(plan.installed_records.get(owner, {}), rows, field):
                yield Reference(
                    f"records:{owner}", owner, None, field, "counters"
                ).issue("numberCounter")


def _restores_number(
    installed: dict[str, Row], incoming: dict[str, Row], field: str
) -> bool:
    for record_id, row in incoming.items():
        value = cast("Row", row["values"]).get(field)
        previous = cast("Row", installed.get(record_id, {}).get("values", {})).get(
            field
        )
        if value is not None and value != previous:
            return True
    return False


def _field_references(
    plan: RestorePlan,
    definitions: tuple[ObjectDefinition, ...],
    records: list[tuple[Reference, str | None]],
    files: list[Reference],
) -> None:
    for obj in definitions:
        fields = [
            f for f in obj.fields if f.type in {"attachments", "image", "rich_text"}
        ]
        for identity, row in plan.records.get(obj.key, {}).items():
            values = cast("Row", row["values"])
            for field in fields:
                if (value := values.get(field.key)) is None:
                    continue
                section = f"records:{obj.key}"
                try:
                    decoded = decode(field, value)
                except ValueValidationError:
                    plan.issues.append(
                        Reference(section, obj.key, identity, field.key, None).issue(
                            "row", "invalidRow"
                        )
                    )
                    continue
                if field.type == "rich_text":
                    records.extend(
                        (Reference(section, obj.key, identity, field.key, ref), owner)
                        for owner, ref in rich_references(value)
                    )
                    continue
                ids = image_files(decoded) if is_string_object(decoded) else decoded
                if isinstance(ids, tuple):
                    files.extend(
                        Reference(
                            section,
                            obj.key,
                            identity,
                            field.key,
                            file_id,
                            (obj.key, identity, field.key),
                        )
                        for file_id in ids
                    )


def _comment_body(
    plan: RestorePlan, row: Row, records: list[tuple[Reference, str | None]]
) -> None:
    values = row.get("attachments")
    if not is_object_array(values) or any(_uuid(item) is None for item in values):
        plan.issues.append(
            Reference(
                "collaboration", comments.name, row["id"], "attachments", None
            ).issue("row", "invalidRow")
        )
        return
    try:
        body = validate_comment_content(
            row.get("body"), tuple(UUID(str(item)) for item in values)
        )
    except ValueValidationError:
        plan.issues.append(
            Reference("collaboration", comments.name, row["id"], "body", None).issue(
                "row", "invalidRow"
            )
        )
        return
    records.extend(
        (Reference("collaboration", comments.name, row["id"], "body", target), owner)
        for owner, target in rich_references(body)
    )


def _document_references(
    plan: RestorePlan,
    name: str,
    row: Row,
    field_keys: set[str],
    records: list[tuple[Reference, str | None]],
) -> None:
    if name == comments.name:
        _comment_body(plan, row, records)
    elif name == "mp_record_feed":
        record = str(row.get("record_id"))
        plan.issues.extend(
            _feed_issues(row, plan.archive_ids.get(record, record), field_keys)
        )
        records.extend(
            (
                Reference("collaboration", name, row["sequence"], column, target),
                expected,
            )
            for column, target, expected in feed_record_refs(row)
        )


def _document_contributions(
    plan: RestorePlan, contributions: dict[Table, list[Reference]]
) -> None:
    for (section, token), refs in plan.document_refs.items():
        if section not in plan.schema and token not in plan.extras.get(section, {}):
            continue
        for ref in refs:
            if isinstance(ref, DocumentResourceReference):
                table = presets if ref.table == presets.name else task_boards
                owner = (ref.object_key, None, None) if ref.object_key else None
                contributions[table].append(
                    Reference(
                        section,
                        token.partition("/")[0],
                        token,
                        ref.field,
                        ref.destination,
                        owner,
                    )
                )


async def validate_supplement_dependencies(
    supplement: BackupSupplement,
    plan: RestorePlan,
    definitions: tuple[ObjectDefinition, ...],
) -> None:
    object_fields = {
        obj.key: {field.key for field in obj.fields} for obj in definitions
    }
    number_fields = {
        obj.key: {
            field.key
            for field in obj.fields
            if field.type in {"auto_number", "expression"}
        }
        for obj in definitions
    }
    expression_fields = {
        obj.key: {field.key for field in obj.fields if field.type == "expression"}
        for obj in definitions
    }
    plan.issues.extend(_missing_number_counters(plan, number_fields))
    plan.issues.extend(_missing_expression_states(plan, expression_fields))
    records: list[tuple[Reference, str | None]] = []
    contributions: dict[Table, list[Reference]] = defaultdict(list)
    _document_contributions(plan, contributions)
    _field_references(plan, definitions, records, contributions[attachments])
    field_keys = {
        f"{obj.key}.{field.key}"
        for obj in definitions
        for field in readable_fields(obj)
    }
    for section, rows in plan.extras.items():
        if section == "counters":
            plan.issues.extend(_counter_issues(rows, object_fields, number_fields))
            continue
        if not rows:
            continue
        tables = {table.name: table for table in await supplement.descriptors(section)}
        for token, row in rows.items():
            name = token.partition("/")[0]
            table = tables.get(name)
            if table is None:
                plan.issues.append(
                    Reference(section, "row", None, "table", None).issue(
                        "table", "invalidRow"
                    )
                )
                continue
            identity = row.get(next(iter(table.primary_key)).name)
            ref = Reference(section, name, identity, "row", None)
            if not _row_shape(table, row, token):
                plan.issues.append(ref.issue("row", "invalidRow"))
                continue
            if name in {
                expression_revisions.name,
                expression_states.name,
            } and not _expression_row_valid(name, row, expression_fields):
                plan.issues.append(ref.issue("expression", "invalidRow"))
                continue
            plan.issues.extend(_row_issues(section, name, identity, row, object_fields))
            for column, target, expected in supplemental_record_references(name, row):
                records.append(
                    (Reference(section, name, identity, column, target), expected)
                )
            _document_references(plan, name, row, field_keys, records)
            for column, target, dest in _contribution_refs(name, row):
                contributions[dest].append(
                    Reference(
                        section,
                        name,
                        identity,
                        column,
                        target,
                        (row["object_id"], row["record_id"], None)
                        if name == comments.name
                        else None,
                    )
                )
    await _validate_records(supplement, plan, records)
    await _validate_contributions(supplement, plan, contributions)


async def _validate_records(
    supplement: BackupSupplement,
    plan: RestorePlan,
    records: list[tuple[Reference, str | None]],
) -> None:
    local = await supplement.records.existing_record_objects(
        {str(ref.target) for ref, _ in records if _uuid(ref.target) is not None}
    )
    local.update(
        {key: owner for owner, changes in plan.records.items() for key in changes}
    )
    for ref, expected in records:
        actual = local.get(str(ref.target))
        valid = (
            actual in TARGETS
            if ref.field.startswith("resource_ids.")
            else actual is not None and (expected is None or actual == expected)
        )
        if not valid:
            plan.issues.append(ref.issue("record"))


async def _validate_contributions(
    supplement: BackupSupplement,
    plan: RestorePlan,
    contributions: dict[Table, list[Reference]],
) -> None:
    for dest, refs in contributions.items():
        if not refs:
            continue
        scoped = dest in {attachments, comments, presets}
        # Only accepted rows can supersede an installed owner.
        available = {
            str(row["id"]): (
                row.get("object_id"),
                row.get("record_id"),
                row.get("field_key"),
            )
            for rows in plan.extras.values()
            for token, row in rows.items()
            if token.startswith(dest.name + "/") and "id" in row
        }
        missing = {
            identity
            for ref in refs
            if (identity := _uuid(ref.target)) and str(identity) not in available
        }
        for batch in batched(missing, 1000, strict=False):
            if scoped:
                statement = select(
                    dest.c.id,
                    objects_table.c.key,
                    dest.c.record_id if dest is not presets else literal(None),
                    dest.c.field_key if dest is attachments else literal(None),
                ).join(objects_table, objects_table.c.id == dest.c.object_id)
                for (
                    key,
                    obj,
                    record,
                    field,
                ) in await supplement.records.uow.session.execute(
                    statement.where(dest.c.id.in_(batch))
                ):
                    available[str(key)] = (
                        obj,
                        str(record) if record is not None else None,
                        field,
                    )
            else:
                ids = await supplement.records.uow.session.scalars(
                    select(dest.c.id).where(dest.c.id.in_(batch))
                )
                available.update(dict.fromkeys(map(str, ids), (None, None, None)))
        for ref in refs:
            owner = available.get(str(ref.target))
            if owner is None:
                plan.issues.append(ref.issue("row"))
            elif ref.owner is not None and owner != ref.owner:
                plan.issues.append(ref.issue("contributionOwner", "invalidReference"))
