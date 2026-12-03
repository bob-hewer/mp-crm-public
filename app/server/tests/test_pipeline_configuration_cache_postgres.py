"""Pipeline templates reuse validation after current PostgreSQL source selection."""

from __future__ import annotations

import asyncio
from functools import partial
from typing import TYPE_CHECKING
from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy import delete, update

from mp_crm.orm.pipelines import configuration
from mp_crm.orm.unit_of_work import SqlAlchemyUnitOfWork
from mp_crm.pipelines.models import SetEffect, stored_configuration
from mp_crm.pipelines.store import PipelineStore
from tests.execution_support import ExpectedRollbackError
from tests.test_identity_postgres import run_identity_scenario
from tests.test_pipelines_postgres import OBJECT, setup

if TYPE_CHECKING:
    from mp_crm.pipelines.models import PipelineConfiguration
    from tests.test_identity_postgres import IdentityHarness

pytestmark = pytest.mark.integration


def renamed(config: PipelineConfiguration, label: str) -> PipelineConfiguration:
    pipeline = config.default
    return config.model_copy(
        update={
            "pipelines": (
                pipeline.model_copy(update={"name": label}),
                *tuple(item for item in config.pipelines if item.id != pipeline.id),
            )
        }
    )


def test_current_reads_reuse_validation_and_isolate_nested_mutation() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, _, config = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        store = await harness.container.get(PipelineStore)
        pipeline = config.default
        stage = pipeline.stages[0].model_copy(
            update={
                "conditions": [{"field": "amount", "op": "gt", "value": 0}],
                "effects": (SetEffect(field="reason", value={"nested": [1]}),),
            }
        )
        config = config.model_copy(
            update={
                "pipelines": (
                    pipeline.model_copy(
                        update={"stages": (stage, *pipeline.stages[1:])}
                    ),
                )
            }
        )
        await raw.execute(lambda: store.save(OBJECT, 2, config))
        revision, first = await raw.execute(lambda: store.get(OBJECT), read=True)
        assert revision == 2  # noqa: PLR2004 - changed source revision.
        conditions = first.default.stages[0].conditions
        assert conditions is not None
        conditions[0]["value"] = 99
        effect = first.default.stages[0].effects[0]
        assert isinstance(effect, SetEffect)
        assert isinstance(effect.value, dict)
        effect.value["nested"] = [99]
        with patch(
            "mp_crm.pipelines.store.stored_configuration",
            side_effect=AssertionError("pipeline validation on a source hit"),
        ):
            _, second = await raw.execute(lambda: store.get(OBJECT), read=True)
            assert second.default.stages[0].conditions == [
                {"field": "amount", "op": "gt", "value": 0}
            ]
            assert second.default.stages[0].effects == (
                SetEffect(field="reason", value={"nested": [1]}),
            )
            listed = await raw.execute(store.all, read=True)
            assert listed == ((OBJECT, revision, second),)
            assert await raw.execute(lambda: store.get("Missing"), read=True) == (
                0,
                type(config)(),
            )

    run_identity_scenario(scenario)


def test_transaction_reuses_source_and_save_invalidates_it() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, _, config = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        store = await harness.container.get(PipelineStore)

        async def operation() -> None:
            first = await store.get(OBJECT)
            missing = await store.get("Missing")
            with patch.object(
                raw.session, "execute", new_callable=AsyncMock
            ) as execute:
                assert await store.get(OBJECT) == first
                assert await store.get("Missing") == missing
                execute.assert_not_called()
            await store.save(OBJECT, first[0] + 1, renamed(config, "New source"))
            assert (await store.get(OBJECT))[1].default.name == "New source"

        await raw.execute(operation)
        assert (await raw.execute(lambda: store.get(OBJECT)))[1].default.name == (
            "New source"
        )

    run_identity_scenario(scenario)


def test_eviction_and_invalid_current_source_cannot_reuse_an_old_graph() -> None:
    async def scenario(harness: IdentityHarness) -> None:
        _, _, config = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        store = PipelineStore(raw)
        initial = await raw.execute(lambda: store.get(OBJECT), read=True)
        for index in range(65):
            candidate = renamed(config, f"Graph {index}")
            await raw.execute(partial(store.save, OBJECT, 1, candidate))
            assert (await raw.execute(lambda: store.get(OBJECT), read=True))[
                1
            ] == candidate
        await raw.execute(partial(store.save, OBJECT, initial[0], initial[1]))
        with patch(
            "mp_crm.pipelines.store.stored_configuration", wraps=stored_configuration
        ) as validate:
            assert await raw.execute(lambda: store.get(OBJECT), read=True) == initial
            assert validate.call_count == 1

        async def poison() -> None:
            await raw.session.execute(
                update(configuration)
                .where(configuration.c.object_key == OBJECT)
                .values(definition={"pipelines": [{"name": "Invalid graph"}]})
            )

        await raw.execute(poison)
        with pytest.raises(ValueError, match="validation error"):
            await raw.execute(lambda: store.get(OBJECT), read=True)
        await raw.execute(partial(store.save, OBJECT, initial[0], initial[1]))
        assert await raw.execute(lambda: store.get(OBJECT), read=True) == initial

    run_identity_scenario(scenario)


def test_own_writes_rollback_cancel_and_independent_owner_follow_current_source() -> (
    None
):
    async def scenario(harness: IdentityHarness) -> None:
        _, _, config = await setup(harness)
        raw = await harness.container.get(SqlAlchemyUnitOfWork)
        store = await harness.container.get(PipelineStore)
        initial = await raw.execute(lambda: store.get(OBJECT), read=True)
        changed = renamed(config, "Candidate")

        async def write(*, cancel: bool) -> None:
            # Deliberately reuse the numerical revision: exact source is the key.
            await store.save(OBJECT, initial[0], changed)
            assert (await store.get(OBJECT))[1].default.name == "Candidate"
            if cancel:
                raise asyncio.CancelledError
            raise ExpectedRollbackError

        for cancel in (False, True):
            with pytest.raises(
                asyncio.CancelledError if cancel else ExpectedRollbackError
            ):
                await raw.execute(partial(write, cancel=cancel))
            assert await raw.execute(lambda: store.get(OBJECT), read=True) == initial

        other_raw = SqlAlchemyUnitOfWork(harness.database.session_factory)
        other = PipelineStore(other_raw)
        committed = renamed(config, "Committed independently")
        await other_raw.execute(lambda: other.save(OBJECT, initial[0], committed))
        assert (await raw.execute(lambda: store.get(OBJECT), read=True))[
            1
        ].default.name == "Committed independently"
        assert await other_raw.execute(lambda: other.get(OBJECT), read=True) == (
            initial[0],
            committed,
        )

        async def remove() -> None:
            await other_raw.session.execute(
                delete(configuration).where(configuration.c.object_key == OBJECT)
            )

        await other_raw.execute(remove)
        assert not (await raw.execute(lambda: store.get(OBJECT), read=True))[
            1
        ].pipelines
        assert await raw.execute(store.all, read=True) == ()

    run_identity_scenario(scenario)
