"""Private HTTP process exposing only authenticated archive restoration and health."""

import os
from collections.abc import Callable, Sequence
from pathlib import Path

from fastapi import FastAPI

from mp_crm.api.publication_proxy import PublisherOnly
from mp_crm.bootstrap.application import create_app
from mp_crm.bootstrap.cli import build_parser, run_server
from mp_crm.core.config import load_settings
from mp_crm.orm.backup_roles import restore_role, restore_secret


def main(argv: Sequence[str] | None = None) -> None:
    arguments = build_parser().parse_args(argv)
    publisher = os.environ.get("MP_CRM_PUBLISHER_DATABASE_USER", "mp_crm_publisher")
    os.environ["MP_CRM_DATABASE_USER"] = restore_role(publisher)
    os.environ["MP_CRM_DATABASE_PASSWORD"] = restore_secret(
        Path(os.environ["MP_CRM_RESTORE_KEY_FILE"])
    )
    settings = load_settings(arguments.env_file)
    settings.restore_publisher_role = publisher

    def application(on_lost: Callable[[], None]) -> FastAPI:
        app = create_app(settings, on_runtime_lost=on_lost)
        app.add_middleware(PublisherOnly, restore_only=True)
        return app

    run_server(settings, application)


if __name__ == "__main__":
    main()
