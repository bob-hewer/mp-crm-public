"""Disposable test stand isolation and destruction contracts."""

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/dev"))

import stand_manager as stands


IDENTIFIER = "0123456789abcdef"


class TestStandContracts(unittest.TestCase):
    def test_environment_isolation(self):
        environment = stands.isolated_environment({
            "PATH": "/usr/bin",
            "MP_CRM_DATABASE_HOST": "production.example.test",
            "MP_CRM_S3_BUCKET": "production",
            "POSTGRES_PASSWORD": "private",
            "BOOTSTRAP_ADMIN_PASSWORD": "private",
            "COMPOSE_PROJECT_NAME": "mp-crm",
            "COMPOSE_FILE": "production.yaml",
            "WEB_HOST": "0.0.0.0",
            "BUILDX_BUILDER": "remote",
        })
        self.assertEqual(environment, {"PATH": "/usr/bin"})

    def test_resolved_configuration_is_private_and_labeled(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)

            with patch.dict(os.environ, {
                "MP_CRM_DATABASE_HOST": "production.example.test",
                "MP_CRM_S3_BUCKET": "production",
                "MP_CRM_IMAGE": "production:latest",
                "COMPOSE_PROJECT_NAME": "mp-crm",
                "WEB_HOST": "0.0.0.0",
            }):
                docker = stands.Docker()
                values, config = stands.prepare(
                    docker, directory, IDENTIFIER, 43210
                )

            self.assertEqual(
                values["MP_CRM_AUTH_WEB_ORIGIN"],
                "http://127.0.0.1:43210",
            )

            self.assertEqual((directory / ".env").stat().st_mode & 0o777, 0o600)

            for section in ("services", "networks", "volumes"):
                for resource in config[section].values():
                    self.assertEqual(
                        resource["labels"][stands.LABEL], IDENTIFIER
                    )

            config["volumes"]["postgres-data"]["external"] = True
            with self.assertRaisesRegex(ValueError, "Non-isolated"):
                stands.validate_configuration(config, IDENTIFIER, 43210)

    def test_foreign_resources_block_destruction(self):
        docker = Mock()
        docker.engine = "test-engine"
        docker.output.side_effect = [
            "foreign-container",
            json.dumps([{
                "Config": {
                    "Labels": {
                        stands.PROJECT_LABEL: stands.project_name(IDENTIFIER)
                    }
                }
            }]),
        ]

        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary)
            directory = state / IDENTIFIER
            directory.mkdir(mode=0o700)
            (directory / "stand.json").write_text(json.dumps({
                "id": IDENTIFIER,
                "engine": docker.engine,
            }))

            with self.assertRaisesRegex(ValueError, "Foreign container"):
                stands.destroy(docker, state, IDENTIFIER)

            docker.run.assert_not_called()
            self.assertTrue(directory.is_dir())

    def test_arbitrary_project_names_are_rejected(self):
        for identifier in ("mp-crm", "mp-crm-dev", "../production"):
            with self.subTest(identifier=identifier):
                with self.assertRaises(ValueError):
                    stands.project_name(identifier)

    def test_unknown_stand_cannot_be_destroyed(self):
        docker = Mock()
        with tempfile.TemporaryDirectory() as temporary:
            with self.assertRaisesRegex(ValueError, "Unknown test stand"):
                stands.destroy(docker, Path(temporary), IDENTIFIER)
        docker.output.assert_not_called()
        docker.run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
