"""Distinct typed writer authorities supplied only by the composition root."""

from dataclasses import dataclass

from mp_crm.records.writer import RecordWriter


@dataclass(frozen=True, slots=True)
class UserRecordCommands:
    writer: RecordWriter


@dataclass(frozen=True, slots=True)
class AccessRecordCommands:
    writer: RecordWriter
