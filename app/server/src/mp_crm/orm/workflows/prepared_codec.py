"""Closed workflow wire codec: structural checks, never graph compilation."""

from __future__ import annotations

import json
import math
from types import UnionType
from typing import (
    Annotated,
    Literal,
    TypeAliasType,
    Union,
    cast,
    get_args,
    get_origin,
    get_type_hints,
)
from uuid import UUID

from pydantic import BaseModel, JsonValue

from mp_crm.core.contracts.value_shapes import is_object_array, is_string_object
from mp_crm.core.workflows.definition import (
    Definition,
    Edge,
    Graph,
    Node,
    Position,
    Trigger,
)
from mp_crm.core.workflows.event_settings import EventSettings
from mp_crm.core.workflows.execution_models import PublishedWorkflow
from mp_crm.core.workflows.form_templates import PreparedForm, prepare_form
from mp_crm.core.workflows.human_models import ApprovalChoice, HumanField, HumanSpec
from mp_crm.core.workflows.timer_models import FieldDateSettings
from mp_crm.orm.workflows.prepared import PreparedWorkflowCatalogue

_MODELS = (
    Definition,
    Graph,
    Node,
    Edge,
    Position,
    Trigger,
    EventSettings,
    FieldDateSettings,
    HumanField,
    HumanSpec,
    ApprovalChoice,
)
_HINTS = {
    model: get_type_hints(model, localns={"PreparedForm": PreparedForm})
    for model in _MODELS
}
_MAX_BYTES = 64 * 1024 * 1024
_MAX_DEPTH = 128
_MAX_ITEMS = 2_000_000
_PAIR = 2
_MODEL = 3
_VERSION = 6
_FORMAT = 3


def _invalid() -> ValueError:
    return ValueError("Invalid prepared workflow wire payload")


def _matches(value: object, hint: object) -> bool:
    if hint is float:
        return type(value) in (int, float)
    if hint is JsonValue or isinstance(hint, TypeAliasType):
        return _json(value)
    origin, args = get_origin(hint), get_args(hint)
    if origin is Annotated:
        return _matches(value, args[0])
    if origin in (Union, UnionType):
        return any(_matches(value, item) for item in args)
    if origin is Literal:
        return any(type(value) is type(item) and value == item for item in args)
    return _matches_container(value, hint, origin, args)


def _matches_container(
    value: object, hint: object, origin: object, args: tuple[object, ...]
) -> bool:
    if origin is tuple and isinstance(value, tuple):
        return all(
            _matches(item, args[0]) for item in cast("tuple[object, ...]", value)
        )
    if origin is list and is_object_array(value):
        return all(_matches(item, args[0]) for item in value)
    if origin is dict and is_string_object(value):
        return all(
            _matches(key, args[0]) and _matches(item, args[1])
            for key, item in value.items()
        )
    return isinstance(hint, type) and type(value) is hint


def _json(value: object) -> bool:
    if value is None or type(value) in (str, bool, int, float):
        return True
    if is_object_array(value):
        return all(_json(item) for item in value)
    return is_string_object(value) and all(_json(item) for item in value.values())


def _encode(value: object) -> object:
    if value is None or type(value) in (str, bool, int, float):
        return value
    if isinstance(value, UUID):
        return ["uuid", str(value)]
    if isinstance(value, BaseModel) and type(value) in _MODELS:
        attributes = {
            key: _encode(getattr(value, key)) for key in type(value).model_fields
        }
        if isinstance(value, Node) and value.kind in {"approval", "form"}:
            form = prepare_form(value)
            attributes["preparedForm"] = _encode(form.spec)
            attributes["dynamicKeys"] = _encode(tuple(form.dynamic))
        return ["model", _MODELS.index(type(value)), attributes]
    if isinstance(value, tuple):
        return ["tuple", [_encode(item) for item in cast("tuple[object, ...]", value)]]
    if is_object_array(value):
        return ["list", [_encode(item) for item in value]]
    if is_string_object(value):
        return ["map", {key: _encode(item) for key, item in value.items()}]
    raise _invalid()


def _decode(value: object, remaining: list[int], depth: int = 0) -> object:
    remaining[0] -= 1
    if remaining[0] < 0 or depth > _MAX_DEPTH:
        raise _invalid()
    if value is None or type(value) in (str, bool, int):
        return value
    if type(value) is float and math.isfinite(value):
        return value
    if not is_object_array(value) or len(value) < _PAIR:
        raise _invalid()
    tag, data = value[0], value[1]
    if tag == "uuid" and len(value) == _PAIR and isinstance(data, str):
        return UUID(data)
    if tag in ("tuple", "list") and len(value) == _PAIR and is_object_array(data):
        items = [_decode(item, remaining, depth + 1) for item in data]
        return tuple(items) if tag == "tuple" else items
    if tag == "map" and len(value) == _PAIR and is_string_object(data):
        return {key: _decode(item, remaining, depth + 1) for key, item in data.items()}
    if (
        tag == "model"
        and len(value) == _MODEL
        and type(data) is int
        and 0 <= data < len(_MODELS)
        and is_string_object(value[2])
    ):
        return _decode_model(data, value[2], remaining, depth)
    raise _invalid()


def _decode_model(
    index: int, encoded: dict[str, object], remaining: list[int], depth: int
) -> BaseModel:
    model = _MODELS[index]
    attributes = {
        key: _decode(item, remaining, depth + 1) for key, item in encoded.items()
    }
    form = attributes.pop("preparedForm", None) if model is Node else None
    dynamic = attributes.pop("dynamicKeys", None) if model is Node else None
    if set(attributes) != set(model.model_fields) or any(
        not _matches(attributes[key], _HINTS[model][key]) for key in model.model_fields
    ):
        raise _invalid()
    restored = model.model_construct(_fields_set=set(attributes), **attributes)
    if isinstance(restored, Node) and restored.kind in {"form", "approval"}:
        if (
            not isinstance(form, HumanSpec)
            or not isinstance(dynamic, tuple)
            or not all(
                isinstance(key, str) and key in restored.config
                for key in cast("tuple[object, ...]", dynamic)
            )
        ):
            raise _invalid()
        keys = cast("tuple[str, ...]", dynamic)
        restored.install_form(
            PreparedForm(form, {key: restored.config[key] for key in keys})
        )
    elif form is not None or dynamic is not None:
        raise _invalid()
    if isinstance(restored, Graph):
        restored.restore_prepared_indexes()
    return restored


def encode(catalogue: PreparedWorkflowCatalogue) -> bytes:
    revision, versions, actions = catalogue.export()
    payload = json.dumps(
        {
            "format": _FORMAT,
            "revision": revision,
            "versions": [
                [
                    str(item.id),
                    str(item.workflow_id),
                    _encode(item.definition),
                    _encode(item.prepared_settings),
                    item.active,
                    item.activation_generation,
                ]
                for item in versions
            ],
            "actions": [
                [key[0], key[1], _encode(value)] for key, value in actions.items()
            ],
        },
        separators=(",", ":"),
        allow_nan=False,
    ).encode()
    if len(payload) > _MAX_BYTES:
        raise _invalid()
    return payload


def decode(payload: bytes) -> PreparedWorkflowCatalogue:
    if len(payload) > _MAX_BYTES:
        raise _invalid()
    document: object = json.loads(payload)
    if (
        not is_string_object(document)
        or set(document) != {"format", "revision", "versions", "actions"}
        or document["format"] != _FORMAT
        or not isinstance(document["revision"], str)
        or not is_object_array(document["versions"])
        or not is_object_array(document["actions"])
    ):
        raise _invalid()
    remaining = [_MAX_ITEMS]
    versions: list[PublishedWorkflow] = []
    for row in document["versions"]:
        if (
            not is_object_array(row)
            or len(row) != _VERSION
            or not isinstance(row[0], str)
            or not isinstance(row[1], str)
            or (row[4] is not None and type(row[4]) is not bool)
            or type(row[5]) is not int
            or row[5] < 0
        ):
            raise _invalid()
        definition, settings = _decode(row[2], remaining), _decode(row[3], remaining)
        if not isinstance(definition, Definition) or (
            settings is not None
            and not isinstance(settings, (EventSettings, FieldDateSettings))
        ):
            raise _invalid()
        versions.append(
            PublishedWorkflow(
                UUID(row[0]), UUID(row[1]), definition, settings, row[4], row[5]
            )
        )
    actions: dict[tuple[str | None, str], tuple[dict[str, object], ...]] = {}
    for row in document["actions"]:
        if (
            not is_object_array(row)
            or len(row) != _MODEL
            or (row[0] is not None and not isinstance(row[0], str))
            or not isinstance(row[1], str)
        ):
            raise _invalid()
        items = _decode(row[2], remaining)
        if not isinstance(items, tuple) or not all(
            is_string_object(item) for item in cast("tuple[object, ...]", items)
        ):
            raise _invalid()
        actions[row[0], row[1]] = cast("tuple[dict[str, object], ...]", items)
    result = PreparedWorkflowCatalogue()
    result.restore(document["revision"], tuple(versions), actions)
    return result
