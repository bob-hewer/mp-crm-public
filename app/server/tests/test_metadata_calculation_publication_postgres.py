"""Default backfill preserves one version; broad stored outputs use existing jobs."""

from __future__ import annotations

from copy import deepcopy
from typing import TYPE_CHECKING, cast
from unittest.mock import patch

import pytest
from sqlalchemy import func, select, update

from mp_crm.core.execution.handler_registry import HandlerRegistry
from mp_crm.orm.calculations.deferred import pending_calculations
from mp_crm.orm.calculations.publication import finish_calculations
from mp_crm.orm.execution.tables import jobs
from mp_crm.records.registry import Registry
from mp_crm.records.storage import identity_table, record_table
from mp_crm.records.writer import RecordWriter
from mp_crm.workers.host import WorkerHost
from tests.execution_support import next_job, pending_jobs
from tests.test_identity_postgres import run_identity_scenario
from tests.test_metadata_prototypes_postgres import entities, entity, fields, publish
from tests.test_record_query_scaling_postgres import seed

if TYPE_CHECKING:
    from sqlalchemy.ext.asyncio import AsyncConnection

    from mp_crm.records.schema_plan import SchemaPlan
    from mp_crm.relations.models import RecordReference
    from tests.test_identity_postgres import IdentityHarness

from mp_crm.core.configuration.administration import ConfigurationAdministration

pytestmark = pytest.mark.integration
DEFAULT = 7
SMALL = 10
LARGE = 1001
MULTIPLIER = 3


class InjectedPublicationFailureError(RuntimeError):
    pass


@pytest.mark.parametrize("count", [SMALL, LARGE])
@pytest.mark.parametrize("rollback", [False, True])
def test_default_and_stored_formula_publication_is_bounded_and_atomic(  # noqa: PLR0915 - one schema/default/job rollback lifecycle.
    count: int, *, rollback: bool
) -> None:
    async def scenario(harness: IdentityHarness) -> None:  # noqa: PLR0915 - compare atomic publication and bounded recovery.
        admin = await harness.bootstrap()
        sources = entities()
        fields(sources[1])["doubled"]["storage"] = "column"
        with patch(
            "tests.test_record_query_scaling_postgres.definitions", return_value=sources
        ):
            definition, _ = await seed(harness, count)
        table = record_table(definition)
        async with harness.database.engine.begin() as connection:
            await connection.execute(
                table.update().values(doubled=table.c.quantity * 2)
            )
        service = await harness.container.get(ConfigurationAdministration)
        before = await service.export(admin.id)
        candidate = deepcopy(cast("dict[str, object]", before["bundle"]))
        changed = entity(candidate)
        fields(changed)["added"] = {"type": "integer", "defaultValue": DEFAULT}
        fields(changed)["doubled"]["formula"] = {
            "enabled": True,
            "expression": "quantity * 3",
        }

        async def fail_after_calculations(
            connection: AsyncConnection,
            plan: SchemaPlan,
            frozen_changes: frozenset[RecordReference],
        ) -> None:
            await finish_calculations(connection, plan, frozen_changes)
            raise InjectedPublicationFailureError

        if rollback:
            with (
                patch(
                    "mp_crm.records.schema.finish_calculations",
                    side_effect=fail_after_calculations,
                ),
                pytest.raises(InjectedPublicationFailureError),
            ):
                await publish(service, admin.id, candidate)
            assert await service.export(admin.id) == before
        else:
            await publish(service, admin.id, candidate)
        registry = await harness.container.get(Registry)
        async with harness.database.engine.connect() as connection:
            current = await registry.get(connection, "QueryRecord")
            table = record_table(current)
            pending = await connection.scalar(
                select(func.count()).select_from(pending_calculations)
            )
            assert pending == int(count > SMALL and not rollback)
            versions = list(
                (
                    await connection.execute(
                        select(identity_table.c.version).where(
                            identity_table.c.object_id == current.id
                        )
                    )
                ).scalars()
            )
            assert versions == [1 if rollback else 2] * count
        if rollback:
            assert current == definition
            async with harness.database.engine.connect() as connection:
                assert (
                    await connection.scalar(
                        select(func.count())
                        .select_from(jobs)
                        .where(jobs.c.handler == "calculations.rebuild")
                    )
                    == 0
                )
            return
        if count > SMALL:
            host = await harness.container.get(WorkerHost)
            handlers = (await harness.container.get(HandlerRegistry)).keys()
            for _ in range(30):
                result = await next_job(
                    host.once,
                    pending_work=lambda: pending_jobs(harness.database, handlers),
                )
                if result.status == "idle":
                    break
                assert result.status in {"queued", "succeeded"}
            else:
                pytest.fail("Bounded rebuild did not finish")
        async with harness.database.engine.connect() as connection:
            rows = (
                await connection.execute(
                    select(
                        table.c.quantity,
                        table.c.doubled,
                        table.c.added,
                        identity_table.c.version,
                        identity_table.c.deleted_at,
                        identity_table.c.id,
                    ).join(identity_table, identity_table.c.id == table.c.record_id)
                )
            ).all()
            assert len(rows) == count
            for quantity, doubled, added, row_version, archived_at, _record_id in rows:
                rebuilt = count == SMALL or archived_at is None
                assert doubled == quantity * (MULTIPLIER if rebuilt else 2)
                assert added == DEFAULT
                assert row_version == 2 + int(
                    count > SMALL and rebuilt and quantity != 0
                )
            assert (
                await connection.scalar(
                    select(func.count()).select_from(pending_calculations)
                )
                == 0
            )
        if count > SMALL:
            archived = next(row for row in rows if row.deleted_at is not None)
            # The shared bulk fixture's historical archive dates are already
            # beyond trash retention. This case exercises an eligible restore.
            async with harness.database.engine.begin() as connection:
                await connection.execute(
                    update(identity_table)
                    .where(identity_table.c.id == archived.id)
                    .values(deleted_at=func.clock_timestamp())
                )
            restored = await (await harness.container.get(RecordWriter)).restore(
                "QueryRecord", archived.id, archived.version
            )
            assert restored.values["doubled"] == archived.quantity * MULTIPLIER
            assert restored.version == archived.version + 1

    run_identity_scenario(scenario, timeout=120)
