"""Private authenticated publisher process, with no deployment owner credential."""

import asyncio
import secrets
from collections.abc import Callable, Sequence
from typing import TYPE_CHECKING, cast

from fastapi import FastAPI, Request, Response
from pydantic import ValidationError

from mp_crm.api.publication_proxy import STARTUP_PATH, PublisherOnly
from mp_crm.bootstrap.application import create_app
from mp_crm.bootstrap.cli import build_parser, run_server
from mp_crm.bootstrap.deployment_lifecycle import managed_deployment
from mp_crm.bootstrap.metadata_startup import (
    load_startup_metadata,
    startup_token,
)
from mp_crm.core.config import Settings, load_settings

if TYPE_CHECKING:
    from dishka import AsyncContainer


def create_publisher_app(
    settings: Settings, *, on_runtime_lost: Callable[[], None] | None = None
) -> FastAPI:
    if settings.publisher_url:
        message = "Publisher process must not proxy publication to another process"
        raise ValueError(message)
    app = create_app(settings, apply_metadata=True, on_runtime_lost=on_runtime_lost)
    root = settings.configuration_source_root
    if root is not None and not managed_deployment():
        token = startup_token(root, initialize=True)
        lock = asyncio.Lock()

        async def reload_for_startup(request: Request) -> Response:
            supplied = request.headers.get("X-MP-Startup-Token", "").encode("latin-1")
            if not secrets.compare_digest(supplied, token.encode("ascii")):
                return Response(status_code=403)
            async with lock:
                await load_startup_metadata(
                    settings, cast("AsyncContainer", app.state.dishka_container)
                )
            return Response(status_code=204)

        app.add_api_route(
            STARTUP_PATH, reload_for_startup, methods=["POST"], include_in_schema=False
        )
    app.add_middleware(PublisherOnly)
    return app


def main(argv: Sequence[str] | None = None) -> None:
    parser = build_parser()
    arguments = parser.parse_args(argv)
    try:
        settings = load_settings(arguments.env_file)
        run_server(
            settings,
            lambda on_lost: create_publisher_app(settings, on_runtime_lost=on_lost),
        )
    except (FileNotFoundError, ValidationError, ValueError) as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
