"""Owner capability/native compiler parity across every supported scalar type."""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import TYPE_CHECKING
from uuid import uuid4

import pytest
from sqlalchemy import Column, MetaData, Table, select, text, update
from sqlalchemy.exc import DBAPIError

from mp_crm.fields.catalogue import SCALAR_TYPES
from mp_crm.orm.field_constraints import field_constraint
from mp_crm.records.codec import encode
from mp_crm.records.models import FieldDefinition
from mp_crm.records.storage import column_type
from tests.test_database_roles_postgres import RoleHarness, run_roles_scenario

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.models import ScalarValue

pytestmark = pytest.mark.integration


@dataclass(frozen=True)
class ScalarCase:
    kind: str
    config: dict[str, object]
    default: ScalarValue
    accepted: tuple[object, ...] = ()
    rejected: tuple[object, ...] = ()


def scalar_cases() -> tuple[ScalarCase, ...]:
    option = "quoted'); DROP TABLE record_identity; --"
    options = [{"key": value, "label": value} for value in ("ok", option)]
    cases = [
        ScalarCase("integer", {"min": 0, "max": 3}, 1, (0, 3), (-1, 4)),
        ScalarCase("uuid", {}, str(uuid4()), (str(uuid4()),)),
        ScalarCase("auto_number", {}, "INV-001", ("INV-002",)),
        ScalarCase("expression", {}, "computed", ("result",)),
        ScalarCase("duration", {}, 1, (0, 315576000), (-1, 315576001)),
        ScalarCase("boolean", {"nullable": False}, default=False, accepted=(True,)),
        ScalarCase(
            "email",
            {"minLength": 3, "maxLength": 32},
            "a@example.com",
            ("b@example.com",),
            ("a", "a" * 33),
        ),
        ScalarCase(
            "phone",
            {"minLength": 3, "maxLength": 16},
            "+442079460018",
            ("+33123456789",),
            ("+1", "0" * 17),
        ),
        ScalarCase(
            "multi_email",
            {"minItems": 1, "maxItems": 2},
            ("a@example.com",),
            (["a@example.com", "b@example.com"],),
            ([], ["a@example.com"] * 3, [None]),
        ),
        ScalarCase(
            "multi_phone",
            {"minItems": 1, "maxItems": 2},
            ("+442079460018",),
            (["+442079460018", "+33123456789"],),
            ([], ["+442079460018"] * 3, [None]),
        ),
        ScalarCase("date", {}, date(2026, 10, 9)),
        ScalarCase("datetime", {}, datetime(2026, 10, 9, tzinfo=UTC)),
        ScalarCase("rich_text", {}, {"type": "doc", "content": []}),
        ScalarCase("image", {}, {"id": "example"}),
        ScalarCase("enum", {"options": options}, "ok", (option,), ("bad",)),
        ScalarCase(
            "multi_enum",
            {"options": options, "minItems": 1, "maxItems": 2},
            ("ok",),
            ([option],),
            ([], ["bad"], ["ok"] * 3, [None]),
        ),
    ]
    cases.extend(
        ScalarCase(
            kind,
            {"min": 0, "max": 3, "precision": 2},
            Decimal("1.20"),
            (Decimal(0), Decimal(3)),
            tuple(
                Decimal(value)
                for value in ("-1", "4", "1.234", "NaN", "Infinity", "-Infinity")
            ),
        )
        for kind in ("decimal", "currency")
    )
    cases.extend(
        ScalarCase(
            kind, {"minLength": 2, "maxLength": 4}, "ok", ("four",), ("a", "fives")
        )
        for kind in ("short_text", "long_text", "url")
    )
    cases.extend(
        ScalarCase(
            kind,
            {"minItems": 1, "maxItems": 2},
            ("x",),
            (["x", "y"],),
            ([], ["x"] * 3, [None]),
        )
        for kind in ("attachments", "multi_url", "string_array")
    )
    return tuple(cases)


async def command(
    connection: AsyncConnection, field: FieldDefinition, operation: str, **extra: object
) -> None:
    payload = {
        "operation": operation,
        "key": field.key,
        "type": field.type,
        "fieldId": str(field.id),
        "config": field.config,
        "required": field.required,
        "archived": False,
        **extra,
    }
    await connection.execute(
        text("SELECT mp_publish_system_field('User', CAST(:payload AS jsonb))"),
        {"payload": json.dumps(payload)},
    )


async def accepts(connection: AsyncConnection, table: Table, value: object) -> bool:
    transaction = await connection.begin_nested()
    try:
        await connection.execute(
            update(table).values({next(iter(table.c)).name: value})
        )
    except DBAPIError:
        return False
    else:
        return True
    finally:
        await transaction.rollback()


async def verify_scalar(case: RoleHarness, sample: ScalarCase) -> None:
    field = FieldDefinition(
        id=uuid4(),
        key="custom" + sample.kind.replace("_", "").title(),
        type=sample.kind,
        required=True,
        has_default=True,
        default=sample.default,
        config=sample.config,
    )
    reference = Table(
        "mp_parity_" + sample.kind,
        MetaData(),
        Column(field.key, column_type(sample.kind), nullable=False),
    )
    if (constraint := field_constraint(reference, field)) is not None:
        reference.append_constraint(constraint)
    user_column = Table(
        "record_User", MetaData(), Column(field.key, column_type(sample.kind))
    )
    async with case.publisher.engine.begin() as publisher:
        await command(publisher, field, "add")
        await command(publisher, field, "backfill", value=encode(sample.default))
        await command(publisher, field, "check")
    async with case.owner.database.engine.begin() as owner:
        await owner.run_sync(reference.create)
        await owner.execute(reference.insert().values({field.key: sample.default}))
        actual = await owner.scalar(select(user_column.c[field.key]))
        assert actual == sample.default
        reflected = list(
            (
                await owner.execute(
                    text(
                        "SELECT format_type(a.atttypid,a.atttypmod) "
                        "FROM pg_attribute a WHERE a.attrelid IN "
                        "(to_regclass(:reference),to_regclass('\"record_User\"')) "
                        "AND a.attname=:key AND a.attnum>0 AND NOT a.attisdropped"
                    ),
                    {"reference": reference.name, "key": field.key},
                )
            ).scalars()
        )
        reference_type, capability_type = reflected
        assert reference_type == capability_type
        for value in (sample.default, *sample.accepted):
            assert await accepts(owner, reference, value), (sample.kind, value)
            assert await accepts(owner, user_column, value), (sample.kind, value)
        for value in sample.rejected:
            assert not await accepts(owner, reference, value), (sample.kind, value)
            assert not await accepts(owner, user_column, value), (sample.kind, value)
        # SQL NULL is explicit: JSONB's application encoder uses JSON null for None.
        for table in (reference, user_column):
            assert not await accepts(owner, table, text("NULL"))
    async with case.publisher.engine.begin() as publisher:
        await command(publisher, field, "check", archived=True)
    async with case.owner.database.engine.begin() as owner:
        assert await accepts(owner, user_column, text("NULL"))
        if sample.rejected:
            assert await accepts(owner, user_column, sample.rejected[0])


def test_user_capabilities_match_native_types_defaults_checks_and_archive() -> None:
    samples = scalar_cases()
    assert {sample.kind for sample in samples} == SCALAR_TYPES

    async def scenario(case: RoleHarness) -> None:
        for sample in samples:
            await verify_scalar(case, sample)

    run_roles_scenario(scenario)
