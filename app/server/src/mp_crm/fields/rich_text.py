"""Bounded TipTap documents. New blocks enter through this trusted node catalogue."""

import json
import re
from urllib.parse import urlsplit
from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.records.errors import fail_value
from mp_crm.records.models import FieldDefinition

MAX_DOCUMENT_BYTES = 1_000_000
MAX_DEPTH = 32
MAX_NODES = 10_000
MAX_LINK_TITLE_LENGTH = 1_000
CONTROL_CHAR_LIMIT = 32
BLOCKS = frozenset(
    {
        "paragraph",
        "heading",
        "bulletList",
        "orderedList",
        "blockquote",
        "codeBlock",
        "horizontalRule",
        "taskList",
    }
)
INLINE = frozenset({"text", "hardBreak", "mention"})
CHILDREN = {
    "doc": BLOCKS,
    "blockquote": BLOCKS,
    "paragraph": INLINE,
    "heading": INLINE,
    "codeBlock": frozenset({"text"}),
    "bulletList": frozenset({"listItem"}),
    "orderedList": frozenset({"listItem"}),
    "taskList": frozenset({"taskItem"}),
    "listItem": BLOCKS,
    "taskItem": BLOCKS,
}
NODE_ATTRIBUTES: dict[str, frozenset[str]] = {
    "doc": frozenset(),
    "paragraph": frozenset(),
    "text": frozenset(),
    "heading": frozenset({"level"}),
    "bulletList": frozenset(),
    "orderedList": frozenset({"start", "type"}),
    "listItem": frozenset(),
    "blockquote": frozenset(),
    "codeBlock": frozenset({"language"}),
    "hardBreak": frozenset(),
    "horizontalRule": frozenset(),
    "taskList": frozenset(),
    "taskItem": frozenset({"checked"}),
    "mention": frozenset({"id", "label", "mentionSuggestionChar"}),
}
MARK_ATTRIBUTES = {
    "bold": frozenset[str](),
    "italic": frozenset[str](),
    "strike": frozenset[str](),
    "underline": frozenset[str](),
    "code": frozenset[str](),
    "link": frozenset({"href", "target", "rel", "class", "title"}),
}


def safe_url(value: object) -> bool:
    if not isinstance(value, str) or any(
        ord(char) < CONTROL_CHAR_LIMIT for char in value
    ):
        return False
    if re.fullmatch(r"/records/[A-Z][A-Za-z0-9]{0,62}/[0-9a-f-]{36}", value):
        return True
    try:
        parsed = urlsplit(value)
        return (
            parsed.scheme in {"https", "http"}
            and bool(parsed.hostname)
            and parsed.username is None
            and parsed.password is None
        )
    except ValueError:
        return False


def _link_attributes(raw: dict[str, object]) -> None:
    if not safe_url(raw.get("href")):
        fail_value("Rich text links require an HTTP(S) or record URL")
    title = raw.get("title")
    if title is not None and (
        not isinstance(title, str) or len(title) > MAX_LINK_TITLE_LENGTH
    ):
        fail_value("Rich text link title must be bounded text")
    for name, allowed_values in {
        "target": (None, "_blank", "_self"),
        "rel": (None, "noopener noreferrer nofollow", "noopener noreferrer"),
        "class": (None,),
    }.items():
        if raw.get(name) not in allowed_values:
            fail_value("Unsupported link presentation")


def _attributes(kind: str, raw: object, allowed: frozenset[str]) -> None:
    if not is_string_object(raw) or set(raw) - allowed:
        fail_value("Unsupported rich text attributes")
    if kind == "link":
        _link_attributes(raw)
    if kind == "taskItem" and not isinstance(raw.get("checked"), bool):
        fail_value("Task item requires a boolean checked state")
    for name in {"level", "start"} & set(raw):
        value = raw[name]
        maximum = 6 if name == "level" else 10_000
        minimum = 0 if name == "start" else 1
        if type(value) is not int or not minimum <= value <= maximum:
            fail_value("Invalid rich text block dimensions")
    if kind == "mention":
        try:
            UUID(str(raw.get("id")))
        except ValueError:
            fail_value("Mention requires a user identity")
    for name in {"language", "label", "mentionSuggestionChar", "type"} & set(raw):
        if raw[name] is not None and not isinstance(raw[name], str):
            fail_value("Invalid rich text attribute value")


def _marks(raw: object) -> None:
    if not is_object_array(raw):
        fail_value("Invalid rich text marks")
    for mark in raw:
        if not is_string_object(mark) or set(mark) - {"type", "attrs"}:
            fail_value("Invalid rich text mark")
        name = mark.get("type")
        if not isinstance(name, str) or name not in MARK_ATTRIBUTES:
            fail_value("Unsupported rich text mark")
        _attributes(name, mark.get("attrs", {}), MARK_ATTRIBUTES[name])


def _node(raw: object) -> list[object]:
    if not is_string_object(raw):
        fail_value("Invalid rich text node")
    kind = raw.get("type")
    if not isinstance(kind, str) or kind not in NODE_ATTRIBUTES:
        fail_value("Unsupported rich text block")
    if set(raw) - {"type", "attrs", "content", "text", "marks"}:
        fail_value("Unsupported rich text properties")
    _attributes(kind, raw.get("attrs", {}), NODE_ATTRIBUTES[kind])
    if kind == "text":
        if not isinstance(raw.get("text"), str) or not raw["text"]:
            fail_value("Text node requires nonempty text")
    elif "text" in raw:
        fail_value("Invalid rich text node text")
    _marks(raw.get("marks", []))
    children = raw.get("content", [])
    if not is_object_array(children):
        fail_value("Invalid rich text children")
    allowed = CHILDREN.get(kind, frozenset[str]())
    if any(
        not is_string_object(child) or child.get("type") not in tuple(allowed)
        for child in children
    ):
        fail_value("Invalid rich text block nesting")
    return children


def document(value: object) -> dict[str, object]:
    if not is_string_object(value) or value.get("type") != "doc":
        fail_value("Rich text requires a TipTap document")
    try:
        encoded = json.dumps(value, ensure_ascii=False, allow_nan=False).encode()
    except (TypeError, ValueError, RecursionError, UnicodeEncodeError):
        fail_value("Invalid rich text document")
    if len(encoded) > MAX_DOCUMENT_BYTES:
        fail_value("Rich text document exceeds its size limit")
    pending: list[tuple[object, int]] = [(value, 0)]
    count = 0
    while pending:
        raw, depth = pending.pop()
        count += 1
        if count > MAX_NODES or depth > MAX_DEPTH:
            fail_value("Rich text document exceeds its structure limit")
        pending.extend((child, depth + 1) for child in _node(raw))
    return value


def has_text(body: dict[str, object]) -> bool:
    pending = [body]
    while pending:
        node = pending.pop()
        if node.get("type") == "mention" or (
            isinstance(node.get("text"), str) and str(node["text"]).strip()
        ):
            return True
        children = node.get("content", [])
        if is_object_array(children):
            pending.extend(child for child in children if is_string_object(child))
    return False


def rich_text(field: FieldDefinition, value: object) -> dict[str, object]:
    result = document(value)
    if field.required and not has_text(result):
        fail_value(f"Field '{field.key}' cannot be empty")
    return result
