"""Match ordinary records by their persisted fields and resolved relationships."""

from __future__ import annotations

import json
from collections import defaultdict, deque
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, cast

from mp_crm.core.configuration.backup_archive import InvalidBackupError, archive_uuid
from mp_crm.core.configuration.backup_projection import Row, validate_records
from mp_crm.core.configuration.backup_resources import pack_json
from mp_crm.core.configuration.backup_rich_text import project_rich_text
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Mapping

    from mp_crm.core.configuration.backup_board_identity import TaskGraphReferences

type _Relation = tuple[str, bytes]
type _Signature = tuple[str, bytes]


@dataclass(frozen=True, slots=True)
class _Record:
    signature: _Signature
    links: dict[_Relation, set[str]]


def _rich_signature(
    field_key: str, document: object, links: dict[_Relation, set[str]]
) -> object:
    # Each mention position constrains one typed target. Body text, labels and
    # external URLs stay in the value signature even if they contain UUID text.
    index = 0

    def edge(owner: str, identity: str) -> str:
        nonlocal index
        links[(f"@rich/{field_key}/{index}", owner.encode())] = {identity}
        index += 1
        return ""

    return project_rich_text(document, edge)


def _records(
    sections: Mapping[str, dict[str, Row]], rich_fields: Mapping[str, set[str]]
) -> dict[str, _Record]:
    records: dict[str, _Record] = {}
    for object_key, rows in sections.items():
        validate_records(rows)
        for identity, row in rows.items():
            if not archive_uuid(identity):
                msg = "Invalid backup record or relation target ID"
                raise InvalidBackupError(msg)
            if identity in records:
                msg = "Backup record identity is shared by different objects"
                raise InvalidBackupError(msg)
            values = cast("Row", row["values"])
            links: dict[_Relation, set[str]] = defaultdict(set)
            comparable = {
                key: value for key, value in values.items() if key != "record_id"
            }
            for key in rich_fields.get(object_key, set()) & comparable.keys():
                comparable[key] = _rich_signature(key, comparable[key], links)
            signature = (object_key, pack_json(comparable))
            for name, edges in cast("dict[str, list[Row]]", row["relations"]).items():
                for edge in edges:
                    target = cast("str", edge["target_id"])
                    if not archive_uuid(target):
                        msg = "Invalid backup record or relation target ID"
                        raise InvalidBackupError(msg)
                    group = (
                        name,
                        pack_json(
                            {
                                key: value
                                for key, value in edge.items()
                                if key not in {"source_id", "target_id"}
                            }
                        ),
                    )
                    if target in links[group]:
                        msg = "Duplicate relation target in archive"
                        raise InvalidBackupError(msg)
                    links[group].add(target)
            records[identity] = _Record(signature, dict(links))
    return records


def _task_ref(
    value: object, slots: dict[str, tuple[str, str]], kind: str
) -> str | None:
    return f"@{kind}/{value}" if isinstance(value, str) and value in slots else None


def _rule_record(
    target: str, attributes: bytes, graph: TaskGraphReferences
) -> _Record | None:
    raw = json.loads(attributes)
    rules = raw.get("transition_rules")
    if not is_string_object(rules) or not is_object_array(
        items := rules.get("stageRules")
    ):
        return None
    links: dict[_Relation, set[str]] = {}
    for index, rule in enumerate(items):
        if not is_string_object(rule):
            continue
        for key, slots, kind in (
            ("predecessorStageId", graph.stages, "stage"),
            ("successorBoardId", graph.boards, "board"),
        ):
            if ref := _task_ref(rule.get(key), slots, kind):
                links[key, pack_json(index)] = {ref}
                rule[key] = None
        if is_object_array(allowed := rule.get("allowedStageIds")):
            for position, stage in enumerate(allowed):
                if ref := _task_ref(stage, graph.stages, "stage"):
                    links["allowedStageIds", pack_json([index, position])] = {ref}
                    allowed[position] = None
    if not links:
        return None
    links["predecessor", b""] = {target}
    return _Record(("@predecessor", pack_json(raw)), links)


def _task_comparison(
    records: dict[str, _Record], tasks: Mapping[str, Row], graph: TaskGraphReferences
) -> None:
    # Virtual nodes live only in the comparison graph. Their prefixed keys
    # cannot collide with record UUIDs and never reach allocation or storage.
    for board, (owner, key) in graph.boards.items():
        local_owner = archive_uuid(owner)
        records["@board/" + board] = _Record(
            ("@board", pack_json([None if local_owner else owner, key])),
            {("list", b""): {owner}} if local_owner else {},
        )
    for stage, (board, key) in graph.stages.items():
        records["@stage/" + stage] = _Record(
            ("@stage", pack_json(key)),
            {("board", b""): {"@board/" + board}},
        )
    for task in tasks:
        _bind_task_comparison(records, task, graph)


def _bind_task_comparison(
    records: dict[str, _Record], task: str, graph: TaskGraphReferences
) -> None:
    if owner := graph.root_owners.get(task):
        records[task] = _Record(("@root", b""), {("owner", b""): {owner}})
        return
    old = records[task]
    values = json.loads(old.signature[1])
    links = dict(old.links)
    for key, slots, kind in (
        ("boardId", graph.boards, "board"),
        ("stageId", graph.stages, "stage"),
    ):
        if ref := _task_ref(values.get(key), slots, kind):
            links["@" + key, b""] = {ref}
            values[key] = None
    for (name, attributes), targets in old.links.items():
        if name != "predecessors":
            continue
        for target in targets:
            if rule := _rule_record(target, attributes, graph):
                vertex = f"@predecessor/{task}/{target}"
                records[vertex] = rule
                links.setdefault(("@predecessors", b""), set()).add(vertex)
                links.pop((name, attributes), None)
    records[task] = _Record(("Task", pack_json(values)), links)


@dataclass(slots=True)
class _Match:
    pending: dict[str, set[str]]
    assigned: dict[str, str] = field(default_factory=dict[str, str])
    used: set[str] = field(default_factory=set[str])

    def alternatives(self, source: str, targets: list[str]) -> Iterator[_Match]:
        for target in targets:
            yield _Match(
                self.pending | {source: {target}},
                self.assigned.copy(),
                self.used.copy(),
            )

    def narrow(
        self, source: _Record, target: _Record, known: Mapping[str, str]
    ) -> bool:
        if source.links.keys() != target.links.keys():
            return False
        for relation in sorted(source.links):
            links = source.links[relation]
            resolved = {
                local
                for identity in links
                if (local := self.assigned.get(identity, known.get(identity)))
                is not None
            }
            unresolved = links - self.assigned.keys() - known.keys()
            local_links = target.links[relation]
            remaining = local_links - resolved
            if not resolved <= local_links or len(unresolved) != len(remaining):
                return False
            for identity in sorted(unresolved):
                allowed = self.pending.get(identity, remaining) & remaining
                if not allowed:
                    return False
                self.pending[identity] = allowed
        return True


@dataclass(slots=True)
class _Matcher:
    incoming: dict[str, _Record]
    installed: dict[str, _Record]
    known: dict[str, str]
    reserved: set[str]

    def match(self, source: str, targets: set[str]) -> dict[str, str] | None:
        # Try complete, injective assignments for each reachable set of
        # relationships. A locally matching pair alone does not prove a cycle.
        branches = [iter((_Match({source: targets}),))]
        while branches:
            state = next(branches[-1], None)
            if state is None:
                branches.pop()
                continue
            while state.pending:
                identity, allowed = state.pending.popitem()
                record = self.incoming.get(identity)
                if record is None:
                    break
                candidates = sorted(
                    target
                    for target in allowed - self.reserved - state.used
                    if (installed := self.installed.get(target)) is not None
                    and installed.signature == record.signature
                )
                if not candidates:
                    break
                if len(candidates) > 1:
                    snapshot = _Match(
                        state.pending.copy(), state.assigned.copy(), state.used.copy()
                    )
                    branches.append(snapshot.alternatives(identity, candidates[1:]))
                target = candidates[0]
                state.assigned[identity] = target
                state.used.add(target)
                if not state.narrow(record, self.installed[target], self.known):
                    break
            else:
                return state.assigned
        return None


def _existing_matches(
    source: dict[str, _Record],
    target: dict[str, _Record],
    fixed: Mapping[str, str],
) -> dict[str, str]:
    by_values: dict[_Signature, set[str]] = defaultdict(set)
    leaves: dict[_Signature, deque[str]] = defaultdict(deque)
    for identity in sorted(target):
        record = target[identity]
        by_values[record.signature].add(identity)
        if not record.links:
            leaves[record.signature].append(identity)

    matcher = _Matcher(source, target, dict(fixed), set(fixed.values()))
    # Prefer records that constrain others so an unrelated leaf tie does not
    # decide the placement of its parent before the parent is examined.
    for identity in sorted(source, key=lambda key: (-len(source[key].links), key)):
        if identity.startswith("@") or identity in matcher.known:
            continue
        record = source[identity]
        if not record.links:
            available = leaves[record.signature]
            while available and available[0] in matcher.reserved:
                available.popleft()
            matched = {identity: available.popleft()} if available else None
        elif candidates := by_values.get(record.signature):
            matched = matcher.match(identity, candidates)
        else:
            matched = None
        if matched:
            matcher.known.update(matched)
            matcher.reserved.update(matched.values())
    return matcher.known


def plan_record_identities(  # noqa: PLR0913 - source and destination schemas differ.
    incoming: Mapping[str, dict[str, Row]],
    installed: Mapping[str, dict[str, Row]],
    fixed: Mapping[str, str],
    allocate: Callable[[str, str], str],
    *,
    source_rich: Mapping[str, set[str]] | None = None,
    installed_rich: Mapping[str, set[str]] | None = None,
    source_tasks: TaskGraphReferences | None = None,
    installed_tasks: TaskGraphReferences | None = None,
) -> dict[str, str]:
    """Return local UUIDs without consulting source UUIDs as destination keys."""
    if any(
        not archive_uuid(source) or not archive_uuid(target)
        for source, target in fixed.items()
    ):
        msg = "Invalid backup record or relation target ID"
        raise InvalidBackupError(msg)
    source = _records(incoming, source_rich or {})
    target = _records(installed, installed_rich or {})
    ordinary = {identity: record.signature[0] for identity, record in source.items()}
    if source_tasks is not None and installed_tasks is not None:
        _task_comparison(source, incoming.get("Task", {}), source_tasks)
        _task_comparison(target, installed.get("Task", {}), installed_tasks)
    mapping = {
        key: value
        for key, value in _existing_matches(source, target, fixed).items()
        if not key.startswith("@")
    }
    unavailable = source.keys() | target.keys() | fixed.keys() | set(mapping.values())
    for identity in sorted(ordinary.keys() - mapping.keys()):
        destination = allocate(ordinary[identity], identity)
        if not archive_uuid(destination) or destination in unavailable:
            msg = "Could not allocate a fresh backup record identity"
            raise InvalidBackupError(msg)
        unavailable.add(destination)
        mapping[identity] = destination
    return mapping
