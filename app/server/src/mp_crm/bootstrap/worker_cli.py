"Run a foreground worker using the installed package and explicitly selected database."

from __future__ import annotations

import argparse
import asyncio
import json
import sys
from pathlib import Path
from typing import TYPE_CHECKING

from pydantic import ValidationError
from sqlalchemy.exc import SQLAlchemyError

from mp_crm.bootstrap.container import create_container
from mp_crm.bootstrap.deployment_lifecycle import (
    admitted_runtime,
    runtime_process_lease,
)
from mp_crm.bootstrap.metadata_startup import load_startup_metadata
from mp_crm.bootstrap.prepared_cache import prepared_caches
from mp_crm.core.config import load_settings
from mp_crm.core.execution.errors import ExecutionError, RuntimeNotReadyError
from mp_crm.orm.execution.runtime_admission import RuntimeAdmission
from mp_crm.orm.workflows.wakeup import listen_workflow_ready
from mp_crm.workers.runtime import WorkerRuntime

if TYPE_CHECKING:
    from collections.abc import Sequence

    from mp_crm.core.config import Settings


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="MP CRM trusted internal worker")
    parser.add_argument("--env-file", type=Path)
    parser.add_argument(
        "--once",
        action="store_true",
        help="claim and execute at most one supported due job",
    )
    parser.add_argument(
        "--poll-seconds",
        type=float,
        default=1.0,
        help=(
            "base empty-queue delay; backs off up to 4 seconds "
            "(or a larger explicit base)"
        ),
    )
    return parser


async def run_worker(settings: Settings, *, once: bool, poll_seconds: float) -> int:
    container = create_container(settings)
    try:
        runtime = await container.get(RuntimeAdmission)
        task = asyncio.current_task()
        if task is None:
            raise RuntimeNotReadyError

        def runtime_lost() -> None:
            task.cancel()

        try:
            async with admitted_runtime(container) as deployment:
                if deployment is None:
                    await load_startup_metadata(settings, container)
                async with prepared_caches(
                    container,
                    role="worker",
                    on_runtime_lost=runtime_lost,
                    deployment=deployment,
                ):
                    host = await container.get(WorkerRuntime)
                    if once:
                        result = await host.once()
                        sys.stdout.write(json.dumps(result.public()) + "\n")
                        return 1 if result.status in {"failed", "lease_lost"} else 0
                    wake = asyncio.Event()
                    async with asyncio.TaskGroup() as group:
                        listener = group.create_task(
                            listen_workflow_ready(
                                settings.database_url.get_secret_value(), wake
                            )
                        )
                        try:
                            await host.run(
                                asyncio.Event(),
                                poll_seconds=poll_seconds,
                                workflow_ready=wake,
                            )
                        finally:
                            listener.cancel()
                    return 0
        except asyncio.CancelledError:
            if runtime.lost:
                raise RuntimeNotReadyError from None
            raise
    finally:
        await container.close()


def main(argv: Sequence[str] | None = None) -> None:
    parser = build_parser()
    arguments = parser.parse_args(argv)
    try:
        settings = load_settings(arguments.env_file)

        # Psycopg async connections require a selector loop on Windows too.
        loop_factory = asyncio.SelectorEventLoop if sys.platform == "win32" else None
        with (
            runtime_process_lease(settings),
            asyncio.Runner(loop_factory=loop_factory) as runner,
        ):
            code = runner.run(
                run_worker(
                    settings, once=arguments.once, poll_seconds=arguments.poll_seconds
                )
            )
    except ValidationError, FileNotFoundError, ExecutionError:
        parser.exit(2, "error: invalid worker configuration or execution state\n")
    except SQLAlchemyError:
        parser.exit(
            1,
            (
                "error: worker storage unavailable; explicit schema install"
                "ation may be required\n"
            ),
        )
    except KeyboardInterrupt:
        parser.exit(130)
    else:
        raise SystemExit(code)


if __name__ == "__main__":
    main()
