"""Independent publication recovery and committed-writer cancellation."""

import asyncio
import gc

import pytest

from mp_crm.core.cache.refresh import PreparedRefreshLoop


def test_change_waits_for_a_new_refresh_after_an_older_sample() -> None:
    async def scenario() -> None:
        entered, release = asyncio.Event(), asyncio.Event()
        source = 1
        samples: list[int] = []
        older_refresh_call = 2

        async def refresh() -> None:
            samples.append(source)
            if len(samples) == older_refresh_call:
                entered.set()
                await release.wait()

        loop = PreparedRefreshLoop(refresh, interval_seconds=60)
        await loop.start()
        older = asyncio.create_task(loop.request_refresh())
        await entered.wait()
        source = 2
        newer = asyncio.create_task(loop.request_refresh())
        release.set()
        await asyncio.gather(older, newer)
        await loop.close()
        assert samples == [1, 1, 2]

    asyncio.run(scenario())


def test_cancelled_writer_does_not_cancel_committed_publication() -> None:
    async def scenario() -> None:
        entered, release, published = asyncio.Event(), asyncio.Event(), asyncio.Event()
        calls = 0

        async def refresh() -> None:
            nonlocal calls
            calls += 1
            if calls > 1:
                entered.set()
                await release.wait()
                published.set()

        loop = PreparedRefreshLoop(refresh, interval_seconds=60)
        await loop.start()
        writer = asyncio.create_task(loop.request_refresh())
        await entered.wait()
        writer.cancel()
        with pytest.raises(asyncio.CancelledError):
            await writer
        release.set()
        await asyncio.wait_for(published.wait(), 1)
        await loop.close()

    asyncio.run(scenario())


def test_close_lets_an_active_refresh_finish_before_releasing_its_owner() -> None:
    async def scenario() -> None:
        entered, release, completed = asyncio.Event(), asyncio.Event(), asyncio.Event()
        calls = 0
        active_call = 2

        async def refresh() -> None:
            nonlocal calls
            calls += 1
            if calls == 1:
                return
            entered.set()
            await release.wait()
            completed.set()

        owner = PreparedRefreshLoop(refresh, interval_seconds=0.001)
        await owner.start()
        await asyncio.wait_for(entered.wait(), 1)
        queued = asyncio.create_task(owner.request_refresh())
        await asyncio.sleep(0)
        close = asyncio.create_task(owner.close())
        await asyncio.sleep(0)
        release.set()
        await asyncio.wait_for(close, 1)
        assert completed.is_set()
        assert calls == active_call
        with pytest.raises(asyncio.CancelledError):
            await queued

    asyncio.run(scenario())


def test_cancelling_close_during_drain_still_joins_the_refresh() -> None:
    async def scenario() -> None:
        entered, release, cleaned = asyncio.Event(), asyncio.Event(), asyncio.Event()
        started = False

        async def refresh() -> None:
            nonlocal started
            if not started:
                started = True
                return
            entered.set()
            try:
                await release.wait()
            finally:
                await asyncio.sleep(0)
                cleaned.set()

        owner = PreparedRefreshLoop(refresh, interval_seconds=0.001)
        await owner.start()
        await asyncio.wait_for(entered.wait(), 1)
        close = asyncio.create_task(owner.close())
        await asyncio.sleep(0)
        close.cancel()
        try:
            with pytest.raises(asyncio.CancelledError):
                await close
            assert cleaned.is_set()
        finally:
            release.set()
            await owner.close()

    asyncio.run(scenario())


def test_background_recovers_without_a_reader_and_close_cancels_work() -> None:
    async def scenario() -> None:
        recovered, blocked, cancelled = (
            asyncio.Event(),
            asyncio.Event(),
            asyncio.Event(),
        )
        calls = 0
        failure_call, recovery_call, blocked_call = 2, 3, 4

        async def refresh() -> None:
            nonlocal calls
            calls += 1
            if calls == failure_call:
                raise ConnectionError
            if calls == recovery_call:
                recovered.set()
            if calls == blocked_call:
                blocked.set()
                try:
                    await asyncio.Event().wait()
                finally:
                    cancelled.set()

        loop = PreparedRefreshLoop(refresh, interval_seconds=0.001)
        await loop.start()
        await asyncio.wait_for(recovered.wait(), 1)
        await asyncio.wait_for(blocked.wait(), 1)
        await loop.close()
        assert cancelled.is_set()
        with pytest.raises(RuntimeError, match="closed"):
            await loop.request_refresh()

    asyncio.run(scenario())


def test_close_stops_when_refresh_cleanup_replaces_cancellation_with_error() -> None:
    async def scenario() -> None:
        entered = asyncio.Event()
        calls = 0
        cancelled_refresh_call = 2

        async def refresh() -> None:
            nonlocal calls
            calls += 1
            if calls == cancelled_refresh_call:
                entered.set()
                try:
                    await asyncio.Event().wait()
                except asyncio.CancelledError as error:
                    # A failed database rollback can replace CancelledError.
                    raise ConnectionError from error

        owner = PreparedRefreshLoop(refresh, interval_seconds=0.001)
        await owner.start()
        await asyncio.wait_for(entered.wait(), 1)
        await asyncio.wait_for(owner.close(), 1)
        assert calls == cancelled_refresh_call
        with pytest.raises(RuntimeError, match="closed"):
            await owner.request_refresh()

    asyncio.run(scenario())


def test_cancelled_writer_failure_is_observed_and_recovery_continues(
    caplog: pytest.LogCaptureFixture,
) -> None:
    async def scenario() -> None:
        entered, release = asyncio.Event(), asyncio.Event()
        calls = 0
        failed_call, recovered_call = 2, 3
        failures: list[dict[str, object]] = []
        event_loop = asyncio.get_running_loop()
        event_loop.set_exception_handler(
            lambda _loop, context: failures.append(context)
        )

        async def refresh() -> None:
            nonlocal calls
            calls += 1
            if calls == failed_call:
                entered.set()
                await release.wait()
                message = "detached publication failure"
                raise ConnectionError(message)

        owner = PreparedRefreshLoop(refresh, interval_seconds=60)
        await owner.start()
        writer = asyncio.create_task(owner.request_refresh())
        await entered.wait()
        writer.cancel()
        with pytest.raises(asyncio.CancelledError):
            await writer
        release.set()
        # A following queued refresh proves the failed task released the lock
        # and its completion callbacks ran; no wall-clock race or long sleep.
        await owner.request_refresh()
        gc.collect()
        await asyncio.sleep(0)
        await owner.close()
        assert calls == recovered_call
        assert failures == []
        assert (
            "Committed publication failed after its writer was cancelled" in caplog.text
        )
        assert "detached publication failure" in caplog.text

    asyncio.run(scenario())
