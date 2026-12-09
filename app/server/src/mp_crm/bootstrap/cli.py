"""Command-line entry point for the Python HTTP server."""

import argparse
from collections.abc import Callable, Sequence
from pathlib import Path

import uvicorn
from fastapi import FastAPI
from pydantic import ValidationError

from mp_crm.bootstrap.application import create_app
from mp_crm.bootstrap.deployment_lifecycle import runtime_process_lease
from mp_crm.core.config import Settings, load_settings
from mp_crm.core.identity.errors import IdentitySchemaError


def build_parser() -> argparse.ArgumentParser:
    """Build the server command-line parser."""
    parser = argparse.ArgumentParser(description="Run the MP CRM Python server")
    parser.add_argument(
        "--env-file",
        type=Path,
        help="explicit dotenv file; no file is searched when omitted",
    )
    return parser


def main(argv: Sequence[str] | None = None) -> None:
    """Validate configuration and run uvicorn."""
    parser = build_parser()
    arguments = parser.parse_args(argv)
    try:
        settings = load_settings(arguments.env_file)
    except (FileNotFoundError, ValidationError) as error:
        parser.error(str(error))
    run_server(
        settings,
        lambda on_lost: create_app(
            settings, apply_metadata=True, on_runtime_lost=on_lost
        ),
    )


def run_server(
    settings: Settings, application: Callable[[Callable[[], None]], FastAPI]
) -> None:
    """Both HTTP roles stop after losing their prepared runtime presence."""
    server: uvicorn.Server | None = None

    def runtime_lost() -> None:
        if server is not None:
            server.should_exit = True

    configuration = uvicorn.Config(
        application(runtime_lost),
        host=str(settings.bind_host),
        port=settings.port,
        log_level=settings.log_level.value.lower(),
        proxy_headers=bool(settings.trusted_proxies),
        forwarded_allow_ips=list(settings.trusted_proxies),
    )
    server = uvicorn.Server(configuration)
    try:
        with runtime_process_lease(settings):
            server.run()
    except IdentitySchemaError as error:
        raise SystemExit(str(error)) from None


if __name__ == "__main__":
    main()
