"""Public record services, imported lazily to avoid metadata/persistence cycles."""

from importlib import import_module
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from mp_crm.records.reader import RecordReader
    from mp_crm.records.schema import SchemaApplier
    from mp_crm.records.writer import RecordWriter

__all__ = ["RecordReader", "RecordWriter", "SchemaApplier"]


_EXPORT_MODULES = {
    "RecordReader": "mp_crm.records.reader",
    "RecordWriter": "mp_crm.records.writer",
    "SchemaApplier": "mp_crm.records.schema",
}


def __getattr__(name: str) -> object:
    module = _EXPORT_MODULES.get(name)
    if module is None:
        message = f"module {__name__!r} has no attribute {name!r}"
        raise AttributeError(message)
    return getattr(import_module(module), name)
