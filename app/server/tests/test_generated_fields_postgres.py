"""Persist generator state and initialize old rows in stable creation order."""

import asyncio
from typing import TYPE_CHECKING, cast
from uuid import UUID

import pytest

from mp_crm.core.contracts import IUnitOfWork
from mp_crm.records.errors import ValueValidationError
from mp_crm.records.generated_values import generated_field_fingerprint
from mp_crm.records.reader import RecordReader
from mp_crm.records.registry import Registry
from mp_crm.records.writer import RecordWriter
from tests.test_calculations_postgres import apply_test_definitions
from tests.test_generated_fields import definition
from tests.test_identity_postgres import run_identity_scenario

if TYPE_CHECKING:
    from mp_crm.records.models import FieldDefinition
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration
OBJECT_KEY = "GeneratedValueCase"
INITIAL_VERSION = 7


async def _fill(writer: RecordWriter, actor_id: UUID, field: FieldDefinition) -> None:
    fingerprint = generated_field_fingerprint(field)
    batch = await writer.fill_generated_field_batch(
        OBJECT_KEY,
        field.id,
        actor_id=actor_id,
        expected_fingerprint=fingerprint,
        limit=1,
    )
    assert batch.processed == 1
    assert not batch.done
    assert batch.after is not None
    tail = await writer.fill_generated_field_batch(
        OBJECT_KEY,
        field.id,
        actor_id=actor_id,
        expected_fingerprint=fingerprint,
        limit=1,
        after=batch.after,
    )
    assert tail.processed == 1
    assert tail.done
    retry = await writer.fill_generated_field_batch(
        OBJECT_KEY,
        field.id,
        actor_id=actor_id,
        expected_fingerprint=fingerprint,
        limit=1,
    )
    assert retry.processed == 0
    assert retry.done


def test_oldest_rows_get_reserved_numbers_across_new_records_and_retries() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        await harness.install_runtime()
        admin = await harness.bootstrap()
        writer = await harness.container.get(RecordWriter)
        reader = await harness.container.get(RecordReader)
        applier_fields = {"name": {"type": "short_text"}}
        await apply_test_definitions(
            harness,
            [
                {
                    "formatVersion": 2,
                    "key": OBJECT_KEY,
                    "titleField": "name",
                    "fields": applier_fields,
                }
            ],
        )
        # The first row deliberately sorts after the second by UUID. Creation
        # dates must lead the backfill order.
        first = await writer.create(
            OBJECT_KEY, {"name": "first"}, record_id=UUID(int=2)
        )
        second = await writer.create(
            OBJECT_KEY, {"name": "second"}, record_id=UUID(int=1)
        )
        source = definition(
            {
                "type": "auto_number",
                "config": {"prefix": "INV-", "suffix": "-A", "digits": 3, "start": 8},
            }
        )
        fields = cast("dict[str, object]", source["fields"])
        fields["token"] = {"type": "uuid", "config": {"version": INITIAL_VERSION}}
        await apply_test_definitions(harness, [source])
        one, two = await asyncio.gather(
            writer.create(OBJECT_KEY, {"name": "one"}),
            writer.create(OBJECT_KEY, {"name": "two"}),
        )
        assert {one.values["generated"], two.values["generated"]} == {
            "INV-010-A",
            "INV-011-A",
        }
        assert UUID(str(one.values["token"])).version == INITIAL_VERSION
        assert one.values["token"] != two.values["token"]
        with pytest.raises(ValueValidationError):
            await writer.create(OBJECT_KEY, {"name": "invalid", "generated": "manual"})
        with pytest.raises(ValueValidationError):
            await writer.update(OBJECT_KEY, one.id, one.version, {"token": None})

        registry = await harness.container.get(Registry)
        async with harness.database.engine.begin() as connection:
            applied = await registry.get(connection, OBJECT_KEY)
        generated = applied.field("generated")
        token = applied.field("token")

        await _fill(writer, admin.id, generated)
        await _fill(writer, admin.id, token)
        filled_first = await reader.get(OBJECT_KEY, first.id)
        filled_second = await reader.get(OBJECT_KEY, second.id)
        assert filled_first.values["generated"] == "INV-008-A"
        assert filled_second.values["generated"] == "INV-009-A"
        assert filled_first.version == first.version + 2
        assert UUID(str(filled_second.values["token"])).version == INITIAL_VERSION
        assert (await reader.get(OBJECT_KEY, one.id)).values == one.values

        uow = await harness.container.get(IUnitOfWork)

        async def rollback_create() -> None:
            await writer.create(OBJECT_KEY, {"name": "rollback"})
            message = "abort generated record creation"
            raise ValueError(message)

        with pytest.raises(ValueError, match="abort generated record creation"):
            await uow.execute(rollback_create)
        after = await writer.create(OBJECT_KEY, {"name": "after"})
        assert after.values["generated"] == "INV-012-A"

    run_identity_scenario(scenario)
