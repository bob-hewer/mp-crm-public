"""Transport-agnostic coarse invalidations for live browser refresh."""

from __future__ import annotations

import asyncio
import json
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import TYPE_CHECKING, cast
from uuid import UUID

from mp_crm.core.execution.i_commit_observer import ICommitObserver

if TYPE_CHECKING:
    from collections.abc import Callable

    from mp_crm.core.execution.changes import Change

type RecordScopes = dict[str, list[str] | None]


def parse_commit_ids(value: object) -> list[str] | None:
    if not isinstance(value, list):
        return None
    entries = cast("list[object]", value)
    if len(entries) != 1:
        return None
    receipt = entries[0]
    if not isinstance(receipt, str):
        return None
    try:
        return [receipt] if str(UUID(receipt)) == receipt else None
    except ValueError:
        return None


def _delivery_metadata(
    commit_ids: object,
    reason: str | None,
    preference_version: object = None,
    resources: tuple[str, ...] | None = None,
) -> dict[str, object]:
    result: dict[str, object] = {}
    if resources is not None:
        result["resources"] = list(resources)
    if type(preference_version) is int and preference_version > 0:
        result["preferenceVersion"] = preference_version
    receipts = parse_commit_ids(commit_ids)
    if receipts is not None:
        result["commitIds"] = receipts
    if reason in {"listener-connected", "listener-reconnected", "queue-overflow"}:
        result["reason"] = reason
    return result


def parse_record_scopes(value: object) -> RecordScopes | None:
    if not isinstance(value, dict):
        return None
    result: RecordScopes = {}
    for key, ids in cast("dict[object, object]", value).items():
        if not isinstance(key, str):
            return None
        if ids is None:
            result[key] = None
        elif isinstance(ids, list) and all(
            isinstance(item, str) for item in cast("list[object]", ids)
        ):
            result[key] = cast("list[str]", ids)
        else:
            return None
    return result


def record_scopes(changes: tuple[Change, ...]) -> RecordScopes:
    result: dict[str, list[str]] = {}
    for change in changes:
        if change.event_type == "record.read" or not change.event_type.startswith(
            ("record.", "relation.")
        ):
            continue
        result.setdefault(change.object_key, []).append(str(change.record_id))
        if change.event_type.startswith("relation."):
            details = json.loads(change.details_json)
            if isinstance(details.get("targetKey"), str) and isinstance(
                details.get("targetId"), str
            ):
                result.setdefault(details["targetKey"], []).append(details["targetId"])
    return {key: sorted(set(ids)) for key, ids in result.items()}


def relation_scopes(changes: tuple[Change, ...]) -> RecordScopes | None:
    """Edge/lifecycle changes affect membership; a scalar-only buffer proves none."""
    related: list[Change] = []
    for change in changes:
        if change.event_type.startswith("relation."):
            details = json.loads(change.details_json)
            if not isinstance(details.get("targetKey"), str) or not isinstance(
                details.get("targetId"), str
            ):
                # An incomplete/raw event cannot prove which inverse changed.
                return None
            related.append(change)
        elif change.event_type in {
            "record.archive",
            "record.restore",
            "record.delete",
            "record.purge",
        }:
            # Archive/restore affects related visibility without removing edges.
            related.append(change)
    return record_scopes(tuple(related))


MAX_PENDING_RECORD_IDS = 1024


class LiveQueue(asyncio.Queue[dict[str, object]]):
    """Coalesce only adjacent, still-pending record notices before projection."""

    def __init__(self) -> None:
        super().__init__(maxsize=128)
        self._tail: dict[str, object] | None = None

    def put_nowait(self, item: dict[str, object]) -> None:
        super().put_nowait(item)
        self._tail = item

    def get_nowait(self) -> dict[str, object]:
        item = super().get_nowait()
        if item is self._tail:
            self._tail = None
        return item

    def coalesce(self, message: dict[str, object]) -> bool:
        tail = self._tail
        if (
            tail is None
            or tail.get("type") != "records.changed"
            or message.get("type") != "records.changed"
            or "fields" in tail
            or "fields" in message
        ):
            return False
        for name in ("records", "relations"):
            previous = parse_record_scopes(tail.get(name))
            incoming = parse_record_scopes(message.get(name))
            if previous is None or incoming is None:
                tail.pop(name, None)  # Unknown membership still requires resync.
                continue
            merged = dict(previous)
            for key, ids in incoming.items():
                if key not in merged:
                    merged[key] = ids
                elif ids is None or merged[key] is None:
                    merged[key] = None
                else:
                    merged[key] = sorted(set(merged[key] or ()) | set(ids))
            if (
                len(merged) + sum(len(ids or ()) for ids in merged.values())
                > MAX_PENDING_RECORD_IDS
            ):
                tail.pop(name, None)
            else:
                tail[name] = merged
        # A scope union cannot be attributed to every constituent transaction.
        # Preserve proof only when all merged hints came from the same commit.
        if parse_commit_ids(tail.get("commitIds")) != parse_commit_ids(
            message.get("commitIds")
        ):
            tail.pop("commitIds", None)
        tail["at"] = message["at"]
        return True


@dataclass(eq=False, slots=True)
class LiveSubscription:
    queue: LiveQueue
    actor_id: str | None = None
    sequence: int = 0
    objects: frozenset[str] | None = None
    watched_objects: Callable[[], frozenset[str]] | None = None

    def interested(self, message: dict[str, object]) -> dict[str, object] | None:
        if (
            self.objects is None
            or message.get("type") != "records.changed"
            or "fields" in message
        ):
            return message
        wanted = self.objects | (
            self.watched_objects() if self.watched_objects else frozenset[str]()
        )
        result = dict(message)
        for name in ("records", "relations"):
            scopes = parse_record_scopes(message.get(name))
            if scopes is None:
                return message  # Unknown scope must retain coarse reconciliation.
            result[name] = {key: ids for key, ids in scopes.items() if key in wanted}
        return result if result["records"] or result["relations"] else None


class LiveUpdateHub:
    """Application-scoped fan-out hub; messages never contain record data."""

    def __init__(self) -> None:
        self._sequence = 0
        self._subscriptions: set[LiveSubscription] = set()

    @property
    def sequence(self) -> int:
        return self._sequence

    def subscribe(self, actor_id: str | None = None) -> LiveSubscription:
        subscription = LiveSubscription(LiveQueue(), actor_id, self._sequence)
        self._subscriptions.add(subscription)
        return subscription

    def unsubscribe(self, subscription: LiveSubscription) -> None:
        self._subscriptions.discard(subscription)

    def publish(  # noqa: PLR0913 - optional scopes, private routing and causal proof
        self,
        event_type: str,
        records: RecordScopes | None = None,
        *,
        actor_id: str | None = None,
        fields: object = None,
        relations: RecordScopes | None = None,
        commit_ids: object = None,
        reason: str | None = None,
        preference_version: object = None,
        resources: tuple[str, ...] | None = None,
    ) -> None:
        self._sequence += 1
        message: dict[str, object] = {
            "type": event_type,
            "sequence": self._sequence,
            "at": datetime.now(UTC).isoformat(),
        }
        if records is not None:
            message["records"] = records
        if fields is not None:
            message["fields"] = fields
        if relations is not None:
            message["relations"] = relations
        message.update(
            _delivery_metadata(commit_ids, reason, preference_version, resources)
        )
        for subscription in tuple(self._subscriptions):
            if actor_id is not None and subscription.actor_id != actor_id:
                continue
            interested = subscription.interested(message)
            if interested is None or subscription.queue.coalesce(interested):
                # The queued envelope is still one delivery. Do not create a
                # sequence gap for changes merged before that delivery starts.
                continue
            subscription.sequence += 1
            # A private notification must not create sequence gaps for other users.
            frame = {**interested, "sequence": subscription.sequence}
            queue = subscription.queue
            if queue.full():
                while not queue.empty():
                    try:
                        queue.get_nowait()
                    except asyncio.QueueEmpty:
                        break
                queue.put_nowait(
                    {
                        "type": "resync",
                        "sequence": subscription.sequence,
                        "at": message["at"],
                        "reason": "queue-overflow",
                    }
                )
            else:
                queue.put_nowait(frame)


def preference_actors(changes: tuple[Change, ...]) -> tuple[str, ...]:
    return tuple(
        sorted(
            {
                str(change.record_id)
                for change in changes
                if change.event_type == "ui.preferences.update"
                and change.object_key == "User"
                and change.record_id is not None
            }
        )
    )


def preference_version(changes: tuple[Change, ...], actor: str) -> int | None:
    versions: list[int] = []
    for change in changes:
        if (
            change.event_type == "ui.preferences.update"
            and str(change.record_id) == actor
        ):
            details = cast("dict[str, object]", json.loads(change.details_json))
            value = details.get("version")
            if type(value) is not int or value <= 0:
                return None
            versions.append(value)
    return max(versions) if versions else None


_PRESENTATION_PATH = re.compile(
    r"navigation/main\.json|settings/preferences\.json|i18n/[a-z]{2,3}(?:-[A-Z]{2})?/common\.json|"
    r"objects/[A-Z][A-Za-z0-9]{0,62}/(?:(?:layouts/(?:detail|create|list|compact|"
    r"mobile_create|mobile_detail|kanban)|i18n/[a-z]{2,3}(?:-[A-Z]{2})?)\.json|views/table-coloring)"
)


def parse_presentation_resources(value: object) -> tuple[str, ...] | None:
    if not isinstance(value, list):
        return None
    paths: set[str] = set()
    for path in cast("list[object]", value):
        if not isinstance(path, str) or not _PRESENTATION_PATH.fullmatch(path):
            return None
        paths.add(path)
    return tuple(sorted(paths))


def presentation_resources(changes: tuple[Change, ...]) -> tuple[str, ...] | None:
    paths: set[str] = set()
    for change in changes:
        if change.event_type == "configuration.publish":
            source = cast("dict[str, object]", json.loads(change.details_json))
            items = parse_presentation_resources(source.get("presentationResources"))
            if not items:
                return None
            paths.update(items)
    return tuple(sorted(paths)) or None


def live_event_types(changes: tuple[Change, ...]) -> tuple[str, ...]:
    """Describe affected caches without record data or read-triggered loops."""
    kinds = {
        change.event_type for change in changes if change.event_type != "record.read"
    }
    result: list[str] = []
    if any(kind.startswith(("record.", "relation.")) for kind in kinds):
        result.append("records.changed")
    publications = [
        change for change in changes if change.event_type == "configuration.publish"
    ]
    navigation_only = bool(publications) and all(
        json.loads(change.details_json).get("navigationOnly") is True
        for change in publications
    )
    paths = presentation_resources(changes)
    if (
        "schema.publish" in kinds
        or (publications and not navigation_only and paths is None)
        or any(
            kind.startswith(("access.", "role.", "group.", "user.")) for kind in kinds
        )
    ):
        result.extend(("metadata.changed", "navigation.changed"))
    elif paths:
        result.append("presentation.changed")
    elif navigation_only:
        result.append("navigation.changed")
    if any(kind.startswith("workflow.") for kind in kinds):
        result.append("workflows.changed")
    if kinds and "records.changed" not in result:
        result.append("operations.changed")
    return tuple(result)


class LiveCommitObserver(ICommitObserver):
    """In-process observer for isolated hosts; production uses transactional NOTIFY."""

    def __init__(self, hub: LiveUpdateHub) -> None:
        self._hub = hub

    def after_commit(self, changes: tuple[Change, ...]) -> None:
        for actor in preference_actors(changes):
            self._hub.publish(
                "preferences.changed",
                actor_id=actor,
                preference_version=preference_version(changes, actor),
            )
        for event in live_event_types(changes):
            self._hub.publish(
                event,
                record_scopes(changes) if event == "records.changed" else None,
                resources=presentation_resources(changes)
                if event == "presentation.changed"
                else None,
                relations=relation_scopes(changes)
                if event == "records.changed"
                else None,
            )
