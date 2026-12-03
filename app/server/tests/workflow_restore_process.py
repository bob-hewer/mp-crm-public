"""Fresh-process calls to real install/worker entry points with isolated settings."""

import argparse
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

from pydantic import SecretStr

from mp_crm.bootstrap import install_cli, worker_cli
from mp_crm.core.config import Settings


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--mode", choices=("install", "worker"), required=True)
    arguments = parser.parse_args()
    settings = Settings.model_validate_json(
        arguments.config.read_text(encoding="utf-8")
    )
    print(json.dumps({"ready": os.getpid()}), flush=True)  # noqa: T201 - exact child cleanup handshake.
    if arguments.mode == "install":
        administrator = install_cli.AdministratorSettings(
            email="", display_name="Administrator", password=SecretStr("")
        )
        with (
            patch.object(install_cli, "load_settings", return_value=settings),
            patch.object(
                install_cli, "AdministratorSettings", return_value=administrator
            ),
            patch.object(sys, "argv", ["mp-crm-install"]),
        ):
            install_cli.main()
    else:
        with patch.object(worker_cli, "load_settings", return_value=settings):
            worker_cli.main(["--once"])


if __name__ == "__main__":
    main()
