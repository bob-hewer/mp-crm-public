"""Classify database conflicts without exposing constraint names or values."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING

from psycopg.errors import UniqueViolation

if TYPE_CHECKING:
    from sqlalchemy.exc import IntegrityError


def integrity_message(error: IntegrityError) -> str:
    original = error.orig
    if isinstance(original, UniqueViolation):
        constraint = original.diag.constraint_name or ""
        table = original.diag.table_name or ""
        if table == "mp_command_replay" and constraint == "mp_command_replay_pkey":
            return "Idempotency key conflicts with an existing request"
        if table.startswith("rel_") and re.fullmatch(
            r"uq_[a-f0-9]{32}_(?:source|target)", constraint
        ):
            return "A unique relation endpoint is already occupied"
        if re.fullmatch(r"rel_unique_[0-9a-f]{32}", table):
            return "A record with these unique values already exists"
        if table.startswith("record_") and constraint.startswith(
            "ix_" + table.removeprefix("record_") + "_"
        ):
            return "A record with these unique values already exists"
    return "Record could not be saved"
