"""Portable references in TipTap mention nodes and internal record link marks."""

from collections.abc import Callable, Iterator, Mapping
from copy import deepcopy
from uuid import UUID

from mp_crm.core.configuration.backup_archive import InvalidBackupError
from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object


def _identity(value: object) -> str | None:
    if isinstance(value, str):
        try:
            return str(UUID(value))
        except ValueError:
            pass
    return None


def _slots(doc: object) -> Iterator[tuple[dict[str, object], str, str, str, str]]:
    if not is_string_object(doc) or doc.get("type") != "doc":
        return
    pending = [doc]
    while pending:
        node = pending.pop()
        attrs = node.get("attrs")
        if (
            node.get("type") == "mention"
            and is_string_object(attrs)
            and (user := _identity(attrs.get("id")))
        ):
            yield attrs, "id", "", "User", user
        marks = node.get("marks")
        if is_object_array(marks):
            for mark in marks:
                if not is_string_object(mark) or mark.get("type") != "link":
                    continue
                attrs = mark.get("attrs")
                if not is_string_object(attrs) or not isinstance(
                    href := attrs.get("href"), str
                ):
                    continue
                match href.split("/"):
                    case ["", "records", owner, raw] if record := _identity(raw):
                        yield attrs, "href", f"/records/{owner}/", owner, record
                    case _:
                        pass
        content = node.get("content")
        if is_object_array(content):
            pending.extend(
                child for child in reversed(content) if is_string_object(child)
            )


def rich_references(doc: object) -> Iterator[tuple[str, str]]:
    for _, _, _, owner, identity in _slots(doc):
        yield owner, identity


def project_rich_text(doc: object, resolve: Callable[[str, str], str]) -> object:
    try:
        projected = deepcopy(doc)
    except RecursionError as exc:
        msg = "Archived rich text exceeds the supported nesting depth"
        raise InvalidBackupError(msg) from exc
    for attrs, key, prefix, owner, identity in _slots(projected):
        attrs[key] = prefix + resolve(owner, identity)
    return projected


def rich_record_values(
    values: dict[str, object], fields: set[str], aliases: Mapping[str, str]
) -> dict[str, object]:
    return values | {
        key: project_rich_text(
            values[key], lambda _, identity: aliases.get(identity, identity)
        )
        for key in fields & values.keys()
    }
