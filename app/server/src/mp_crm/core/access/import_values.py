"""Convert spreadsheet cells to ordinary CRM record input values."""

import json
import re
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Literal, cast
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from mp_crm.core.contracts.value_shapes import is_object_array
from mp_crm.fields.catalogue import ARRAY_TYPES
from mp_crm.records.errors import fail_localized_value

type UserFallback = Literal["system", "currentUser", "administrator"]
type RelationFallbackMode = Literal["skip", "text", "reject"]

type ImportCell = str | int | float | bool | None


@dataclass(frozen=True, slots=True)
class ImportColumn:
    column: int
    field: str
    new_field: tuple[str, str] | None = None


@dataclass(frozen=True, slots=True)
class RelationFallback:
    mode: RelationFallbackMode
    field: str | None = None


@dataclass(frozen=True, slots=True)
class ImportTable:
    model_revision: str
    headers: list[str]
    rows: list[list[ImportCell]]
    mapping: tuple[ImportColumn, ...]
    time_zone: str
    title_locale: str
    user_fallback: UserFallback = "system"
    relation_fallbacks: dict[str, RelationFallback] | None = None

    def validate(self) -> None:
        columns = {entry.column for entry in self.mapping}
        fields = {entry.field for entry in self.mapping}
        if (
            not self.mapping
            or len(columns) != len(self.mapping)
            or len(fields) != len(self.mapping)
        ):
            fail_localized_value(
                "importErrorDuplicateMapping",
                "Each column and field must be mapped only once.",
            )
        if min(columns) < 0 or max(columns) >= len(self.headers):
            fail_localized_value("importErrorColumn", "Указан неверный номер колонки.")
        for number, row in enumerate(self.rows, 2):
            if len(row) != len(self.headers):
                fail_localized_value(
                    "importErrorRowWidth",
                    f"Строка {number}: ожидается по одному значению на заголовок.",
                    number,
                )


def source_datetime(value: ImportCell, zone: str) -> datetime:
    result = _calendar_value(value)
    if result.tzinfo is not None:
        return result.astimezone(UTC)
    try:
        local = result.replace(tzinfo=ZoneInfo(zone))
    except (ValueError, ZoneInfoNotFoundError):
        fail_localized_value("importErrorZone", "Укажите действительный часовой пояс.")
    if local.utcoffset() != local.replace(fold=1).utcoffset():
        fail_localized_value(
            "importErrorAmbiguousTime",
            "При переходе часов указанное местное время неоднозначно или отсутствует. "
            "Дополните время явным смещением UTC.",
        )
    return local.astimezone(UTC)


def _calendar_value(value: ImportCell) -> datetime:
    text = re.sub(
        r"^(\d{2})\.(\d{2})\.(\d{4})(?=$|[ T])",
        r"\3-\2-\1",
        str(value).strip(),
    )
    try:
        return datetime.fromisoformat(text)
    except ValueError:
        fail_localized_value(
            "importErrorDate",
            "Пример даты: 16.09.2026 или 2026-09-16. При необходимости добавьте время.",
        )


def array_cell(value: ImportCell) -> list[object]:
    if isinstance(value, str) and value.lstrip().startswith("["):
        try:
            parsed = cast("object", json.loads(value))
        except ValueError:
            fail_localized_value(
                "importErrorArray", "Используйте JSON-массив для списка значений."
            )
        if is_object_array(parsed):
            return parsed
        fail_localized_value("importErrorArray", "Ожидается список значений.")
    return [value]


def scalar_cell(kind: str, value: ImportCell, zone: str) -> object:
    if kind in ARRAY_TYPES:
        return array_cell(value)
    if kind == "boolean":
        choices = {
            "true": True,
            "false": False,
            "да": True,
            "нет": False,
            "1": True,
            "0": False,
        }
        key = str(value).strip().lower()
        if key not in choices:
            fail_localized_value(
                "importErrorBoolean", "Для логического поля укажите да или нет."
            )
        return choices[key]
    if kind in {"integer", "duration"}:
        try:
            return int(str(value))
        except ValueError:
            fail_localized_value(
                "importErrorInteger", "Для этого поля требуется целое число."
            )
    if kind == "datetime":
        return source_datetime(value, zone).isoformat()
    if kind == "date":
        return _calendar_value(value).date().isoformat()
    return str(value)
