"""JSON-only prepared UI resources, detached from actor-specific projection."""

from __future__ import annotations

import json
from copy import deepcopy
from dataclasses import dataclass
from typing import cast
from uuid import UUID

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.options.sources import parse_catalogs
from mp_crm.presentation.layouts import KINDS, LayoutDocument
from mp_crm.records.errors import DefinitionError

_MAX_BYTES = 64 * 1024 * 1024
_LAYOUT_PARTS = 3
_FORMAT = 2


@dataclass(frozen=True, slots=True)
class PreparedPresentation:
    revision: str
    layouts: dict[tuple[UUID, str], LayoutDocument]
    resources: dict[str, object]

    def resource_copy(self) -> dict[str, object]:
        return deepcopy(self.resources)


def encode(state: PreparedPresentation) -> bytes:
    # Independent publishers must hash the same layouts to the same Redis part.
    layouts = sorted(state.layouts.items())
    pool = tuple(dict.fromkeys(document for _, document in layouts))
    references = {document: index for index, document in enumerate(pool)}
    result = json.dumps(
        {
            "format": _FORMAT,
            "revision": state.revision,
            "documents": [[item.entity, item.kind, item.source] for item in pool],
            "layouts": [
                [str(key[0]), key[1], references[document]] for key, document in layouts
            ],
            "resources": state.resources,
        },
        separators=(",", ":"),
        allow_nan=False,
    ).encode()
    if len(result) > _MAX_BYTES:
        msg = "Prepared UI payload exceeds limit"
        raise ValueError(msg)
    return result


def decode(payload: bytes) -> PreparedPresentation:
    if len(payload) > _MAX_BYTES:
        msg = "Prepared UI payload exceeds limit"
        raise ValueError(msg)
    document: object = json.loads(payload)
    if (
        not is_string_object(document)
        or set(document) != {"format", "revision", "layouts", "resources", "documents"}
        or type(document["format"]) is not int
        or document["format"] != _FORMAT
        or not isinstance(document["revision"], str)
        or not is_object_array(document["layouts"])
        or not is_object_array(document["documents"])
        or not is_string_object(document["resources"])
    ):
        msg = "Invalid prepared UI envelope"
        raise ValueError(msg)
    resources = document["resources"]
    if (
        set(resources) != {"navigation", "translations", "sourceDigest", "catalogs"}
        or not is_object_array(resources["catalogs"])
        or (
            resources["navigation"] is not None
            and not is_object_array(resources["navigation"])
        )
        or not is_string_object(resources["translations"])
        or (
            resources["sourceDigest"] is not None
            and not isinstance(resources["sourceDigest"], str)
        )
    ):
        msg = "Invalid prepared UI resources"
        raise ValueError(msg)
    try:
        parse_catalogs(resources["catalogs"])
    except DefinitionError as error:
        msg = "Invalid prepared catalog resources"
        raise ValueError(msg) from error
    layouts: dict[tuple[UUID, str], LayoutDocument] = {}
    pool = _documents(document["documents"])
    for row in document["layouts"]:
        if (
            not is_object_array(row)
            or len(row) != _LAYOUT_PARTS
            or not isinstance(row[0], str)
            or not isinstance(row[1], str)
            or type(row[2]) is not int
        ):
            msg = "Invalid prepared layout row"
            raise ValueError(msg)
        object_id, kind, reference = row[0], row[1], row[2]
        if kind not in KINDS or not 0 <= reference < len(pool):
            msg = "Invalid prepared layout shape"
            raise ValueError(msg)
        key = (UUID(object_id), kind)
        if key in layouts:
            msg = "Duplicate prepared layout"
            raise ValueError(msg)
        # Card variants intentionally share the migrated detail document.
        layouts[key] = pool[reference]
    return PreparedPresentation(document["revision"], layouts, resources)


def _documents(rows: list[object]) -> tuple[LayoutDocument, ...]:
    result: list[LayoutDocument] = []
    for row in rows:
        if (
            not is_object_array(row)
            or len(row) != _LAYOUT_PARTS
            or not all(isinstance(item, str) for item in row)
        ):
            message = "Invalid prepared layout document"
            raise ValueError(message)
        entity, kind, source = cast("list[str]", row)
        if kind not in KINDS or not is_string_object(json.loads(source)):
            message = "Invalid prepared layout source"
            raise ValueError(message)
        result.append(LayoutDocument(entity, kind, source))
    return tuple(result)
