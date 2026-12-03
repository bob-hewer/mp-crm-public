"""Resolve installation-local CRM task owner identities in older archives."""

from collections import defaultdict, deque
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Never

from mp_crm.core.configuration.backup_archive import (
    BackupDependencyError,
    InvalidBackupError,
    archive_uuid,
    dependency_issue,
)
from mp_crm.core.configuration.backup_projection import Row
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object

TASK_SECTIONS = frozenset({"settings", "collaboration"})


def _list_token(owner: object) -> str:
    return f"mp_task_board_list/{pack_json([owner]).decode()}"


def _reject_conflict(
    entity: str, identity: object, field: str, reference: object
) -> Never:
    raise BackupDependencyError(
        [
            dependency_issue(
                section="settings"
                if entity == "mp_task_board_list"
                else "collaboration",
                entity=entity,
                identity=identity,
                field=field,
                reference=reference,
                expected="objectKey",
                reason="conflictingOwnerEvidence",
            )
        ]
    )


def _normalize_row(
    token: str, row: Row, resolved: Mapping[str, str]
) -> tuple[str, Row]:
    table = token.partition("/")[0]
    if table == "mp_task_board_list":
        owner = row.get("crm_owner")
        if owner is None:
            return token, row
        if owner != row.get("list_id") or token != _list_token(owner):
            _reject_conflict(table, row.get("list_id"), "crm_owner", owner)
        if isinstance(owner, str) and owner in resolved:
            key = resolved[owner]
            return _list_token(key), row | {"list_id": key, "crm_owner": key}
    elif table in {"mp_task_board", "mp_task_list_location"}:
        column = "list_id" if table == "mp_task_board" else "crm_id"
        source = row.get(column)
        if isinstance(source, str) and source in resolved:
            return token, row | {column: resolved[source]}
    return token, row


@dataclass(frozen=True)
class ArchiveTaskOwners:
    resolved: dict[str, str]

    def normalize(self, rows: dict[str, Row]) -> dict[str, Row]:
        normalized: dict[str, Row] = {}
        for token, row in rows.items():
            identity, incoming = _normalize_row(token, row, self.resolved)
            if identity in normalized:
                msg = "Duplicate task settings after resolving archive owners"
                raise InvalidBackupError(msg)
            normalized[identity] = incoming
        return normalized


def _root_owner_refs(
    collaboration: Mapping[str, Row], tasks: Mapping[str, Row]
) -> dict[str, str]:
    roots: dict[str, tuple[str, str]] = {}
    for token, root in collaboration.items():
        if not token.startswith("mp_crm_task_root/"):
            continue
        task, record = (
            archive_uuid(root.get("task_id")),
            archive_uuid(root.get("record_id")),
        )
        key = root.get("object_key")
        if (
            task
            and record
            and isinstance(key, str)
            and token == (f"mp_crm_task_root/{pack_json([record]).decode()}")
        ):
            previous = roots.setdefault(task, (key, record))
            if previous != (key, record):
                _reject_conflict("mp_crm_task_root", record, "object_key", key)

    # Moving a task beneath a CRM root places the branch in that root's
    # list. Require both the typed context edge and the parent edge before
    # using a child as a witness. Unrelated contexts alone prove nothing.
    owners = _branch_owners(roots, tasks)
    refs: dict[str, str] = {}
    for token, location in collaboration.items():
        task = archive_uuid(location.get("task_id"))
        source = archive_uuid(location.get("crm_id"))
        if (
            not task
            or not source
            or location.get("kind") != "crm"
            or token != (f"mp_task_list_location/{pack_json([task]).decode()}")
        ):
            continue
        owner = owners.get(task)
        if owner and refs.setdefault(source, owner[0]) != owner[0]:
            _reject_conflict("mp_task_list_location", task, "crm_id", source)
    return refs


def _branch_owners(
    roots: dict[str, tuple[str, str]], tasks: Mapping[str, Row]
) -> dict[str, tuple[str, str]]:
    children: dict[str, list[tuple[str, tuple[str, str]]]] = defaultdict(list)
    for task, row in tasks.items():
        branch = _parent_contexts(task, row)
        if branch:
            parent, context = branch
            children[parent].append((task, context))
    owners = dict(roots)
    pending = deque(roots)
    while pending:
        parent = pending.popleft()
        owner = owners[parent]
        for child, context in children.get(parent, ()):
            if child not in owners and owner == context:
                owners[child] = owner
                pending.append(child)
    return owners


def _parent_contexts(task: str, record: Row) -> tuple[str, tuple[str, str]] | None:
    identity, relations = record.get("identity"), record.get("relations")
    if (
        not is_string_object(identity)
        or identity.get("id") != task
        or not is_string_object(relations)
    ):
        return None
    parents, contexts = relations.get("parent"), relations.get("contexts")
    if (
        not is_object_array(parents)
        or len(parents) != 1
        or not is_object_array(contexts)
        or len(contexts) != 1
        or relations.get("lists")
    ):
        return None
    parent = parents[0]
    if not is_string_object(parent) or parent.get("source_id") != task:
        return None
    if not (parent_id := archive_uuid(parent.get("target_id"))):
        return None
    context = contexts[0]
    if (
        is_string_object(context)
        and context.get("source_id") == task
        and isinstance(key := context.get("target_object_id"), str)
        and (target := archive_uuid(context.get("target_id")))
    ):
        return parent_id, (key, target)
    return None


def resolve_task_owners(
    archived_rows: Mapping[str, dict[str, Row]], installed: Mapping[str, str]
) -> ArchiveTaskOwners:
    settings = archived_rows.get("settings", {})
    collaboration = archived_rows.get("collaboration", {})
    crm_owners = {
        source
        for rows, table, column in (
            (settings, "mp_task_board_list/", "crm_owner"),
            (collaboration, "mp_task_list_location/", "crm_id"),
            (settings, "mp_task_board/", "list_id"),
        )
        for token, row in rows.items()
        if token.startswith(table) and (source := archive_uuid(row.get(column)))
    }
    record_owners = {
        source
        for token, row in settings.items()
        if token.startswith("mp_task_board_list/")
        and row.get("crm_owner") is None
        and (source := archive_uuid(row.get("list_id")))
    }
    from_graph = _root_owner_refs(collaboration, archived_rows.get("records:Task", {}))
    known = {**installed, **from_graph}
    resolved = {
        source: known[source] for source in (crm_owners - record_owners) & known.keys()
    }
    seen: set[str] = set()
    for source, key in sorted(resolved.items()):
        if installed.get(source, key) != key or key in seen:
            _reject_conflict("mp_task_board_list", source, "crm_owner", source)
        seen.add(key)
    return ArchiveTaskOwners(resolved)


def root_binding_issues(
    tasks: Mapping[str, Row],
    previous: Mapping[str, Row],
    selected: Mapping[str, Row],
) -> list[Row]:
    """A managed root, its single owning record and its context edge agree."""
    bindings: dict[str, tuple[object, object]] = {}
    issues: list[Row] = []
    for token, binding in (dict(previous) | dict(selected)).items():
        if not token.startswith("mp_crm_task_root/"):
            continue
        task = str(binding.get("task_id"))
        owner = binding.get("object_key"), binding.get("record_id")
        if bindings.setdefault(task, owner) != owner:
            issues.append(_root_issue(task, "task_id", owner[1]))
    for task, row in tasks.items():
        values = row.get("values")
        if not is_string_object(values):
            continue
        owner = bindings.get(task)
        if (values.get("isCrmRoot") is True) != (owner is not None):
            issues.append(_root_issue(task, "isCrmRoot", task))
        elif owner is not None:
            relations = row.get("relations")
            edges = relations.get("contexts") if is_string_object(relations) else None
            if (
                not is_object_array(edges)
                or len(edges) != 1
                or not is_string_object(edges[0])
                or (edges[0].get("target_object_id"), edges[0].get("target_id"))
                != owner
            ):
                issues.append(_root_issue(task, "contexts", owner[1]))
    return issues


def _root_issue(task: str, field: str, reference: object) -> Row:
    return dependency_issue(
        section="collaboration",
        entity="mp_crm_task_root",
        identity=task,
        field=field,
        reference=reference,
        expected="rootOwner",
        reason="missingTarget",
    )
