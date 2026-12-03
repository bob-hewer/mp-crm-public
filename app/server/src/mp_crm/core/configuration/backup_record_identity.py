"""Match ordinary records by their persisted fields and resolved relationships."""

from __future__ import annotations

from collections import defaultdict, deque
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, cast
from uuid import UUID

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.configuration.backup_projection import Row, validate_records
from mp_crm.core.configuration.backup_resources import pack_json

if TYPE_CHECKING:
    from collections.abc import Callable, Iterator, Mapping

type _Relation = tuple[str, bytes]
type _Signature = tuple[str, bytes]


@dataclass(frozen=True, slots=True)
class _Record:
    signature: _Signature
    links: dict[_Relation, set[str]]


def _is_uuid(value: str) -> bool:
    try:
        return str(UUID(value)) == value
    except ValueError:
        return False


def _records(sections: Mapping[str, dict[str, Row]]) -> dict[str, _Record]:
    records: dict[str, _Record] = {}
    for object_key, rows in sections.items():
        validate_records(rows)
        for identity, row in rows.items():
            if not _is_uuid(identity):
                msg = "Invalid backup record or relation target ID"
                raise InvalidBackupError(msg)
            if identity in records:
                msg = "Backup record identity is shared by different objects"
                raise InvalidBackupError(msg)
            values = cast("Row", row["values"])
            signature = (
                object_key,
                pack_json(
                    {key: value for key, value in values.items() if key != "record_id"}
                ),
            )
            links: dict[_Relation, set[str]] = defaultdict(set)
            for name, edges in cast("dict[str, list[Row]]", row["relations"]).items():
                for edge in edges:
                    target = cast("str", edge["target_id"])
                    if not _is_uuid(target):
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
        if identity in matcher.known:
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


def plan_record_identities(
    incoming: Mapping[str, dict[str, Row]],
    installed: Mapping[str, dict[str, Row]],
    fixed: Mapping[str, str],
    allocate: Callable[[str, str], str],
) -> dict[str, str]:
    """Return local UUIDs without consulting source UUIDs as destination keys."""
    if any(
        not _is_uuid(source) or not _is_uuid(target) for source, target in fixed.items()
    ):
        msg = "Invalid backup record or relation target ID"
        raise InvalidBackupError(msg)
    source = _records(incoming)
    target = _records(installed)
    mapping = _existing_matches(source, target, fixed)
    unavailable = source.keys() | target.keys() | fixed.keys() | set(mapping.values())
    for identity in sorted(source.keys() - mapping.keys()):
        destination = allocate(source[identity].signature[0], identity)
        if not _is_uuid(destination) or destination in unavailable:
            msg = "Could not allocate a fresh backup record identity"
            raise InvalidBackupError(msg)
        unavailable.add(destination)
        mapping[identity] = destination
    return mapping
