"""Read-only native metadata containers; explicit deep copies remain editable."""

from __future__ import annotations

from copy import deepcopy
from dataclasses import fields, is_dataclass, replace
from typing import Never, Self, cast


def _reject(*_args: object, **_kwargs: object) -> Never:
    message = "Published metadata is immutable"
    raise TypeError(message)


class FrozenDict[K, V](dict[K, V]):
    __setitem__ = _reject
    __delitem__ = _reject
    __ior__ = _reject
    clear = _reject
    pop = _reject
    popitem = _reject
    setdefault = _reject
    update = _reject

    def __deepcopy__(self, memo: dict[int, object]) -> dict[K, V]:
        return deepcopy(dict(self), memo)


class FrozenList[T](list[T]):
    __setitem__ = _reject
    __delitem__ = _reject
    __iadd__ = _reject
    __imul__ = _reject
    append = _reject
    clear = _reject
    extend = _reject
    insert = _reject
    pop = _reject
    remove = _reject
    reverse = _reject
    sort = _reject

    def __deepcopy__(self, memo: dict[int, object]) -> list[T]:
        return deepcopy(list(self), memo)


class PublishedGraph:
    """Compilation can build a graph; publication seals its attribute bindings."""

    sealed = False

    def __setattr__(self, name: str, value: object) -> None:
        if self.sealed:
            _reject()
        object.__setattr__(self, name, value)

    def __delattr__(self, name: str) -> None:
        if self.sealed:
            _reject()
        object.__delattr__(self, name)

    def __deepcopy__(self, memo: dict[int, object]) -> Self:
        if self.sealed:
            return self
        copied = type(self).__new__(type(self))
        memo[id(self)] = copied
        for key, value in vars(self).items():
            object.__setattr__(copied, key, deepcopy(value, memo))
        return copied


def freeze_native[T](value: T) -> T:
    """Copy a prepared native value graph once, preserving internal aliases."""
    memo: dict[int, object] = {}

    def visit(item: object) -> object:
        identity = id(item)
        cached = memo.get(identity)
        if cached is not None:
            return cached
        if isinstance(item, dict):
            entries = cast("dict[object, object]", item)
            result = FrozenDict(
                {visit(key): visit(value) for key, value in entries.items()}
            )
        elif isinstance(item, list):
            result = FrozenList(visit(value) for value in cast("list[object]", item))
        elif isinstance(item, tuple):
            result = tuple(visit(value) for value in cast("tuple[object, ...]", item))
        elif isinstance(item, (set, frozenset)):
            result = frozenset(visit(value) for value in cast("set[object]", item))
        elif is_dataclass(item) and not isinstance(item, type):
            result = replace(
                item,
                **{
                    field.name: visit(getattr(item, field.name))
                    for field in fields(item)
                },
            )
        else:
            return item
        memo[identity] = result
        return result

    return cast("T", visit(value))
