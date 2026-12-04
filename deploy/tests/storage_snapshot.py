"""Provider handoff and checksummed snapshot inventory, without provider credentials."""

import hashlib
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

DEPLOY = Path(__file__).resolve().parents[1]


class StorageSnapshotTest(unittest.TestCase):
    def test_verify_before_provider_and_preserve_backend_identity(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            hook = root / "provider"
            hook.write_text(
                "#!/usr/bin/env python3\nimport json,sys\nfrom pathlib import Path\n"
                "root=Path(__file__).parent\n"
                "(root/'request').write_text(sys.stdin.read())\n"
                "if sys.argv[1]=='backup': print('test-snapshot-id')\n"
            )
            hook.chmod(0o700)
            target = root / "storage.json"
            env = {
                "MP_CRM_S3_ENDPOINT": "https://s3.test",
                "MP_CRM_S3_BUCKET": "files",
                "MP_CRM_S3_REGION": "west",
                "MP_CRM_S3_SECRET_KEY": "private",
            }
            settings = {"services": {"app": {"environment": env}}}

            def provider(action, check=True):
                return subprocess.run(
                    [
                        sys.executable,
                        DEPLOY / "storage_snapshot.py",
                        action,
                        hook,
                        target,
                    ],
                    input=json.dumps(settings),
                    text=True,
                    capture_output=True,
                    check=check,
                )

            provider("backup")
            self.assertNotIn("private", target.read_text())
            files = [
                "settings.env",
                "snapshot.meta",
                "database.dump",
                "configuration.tar.gz",
                "files.tar.gz",
                "storage.json",
            ]
            for name in files[:-1]:
                (root / name).write_text(
                    "format=2\n" if name == "snapshot.meta" else ""
                )
            checksums = []
            for name in files:
                digest = hashlib.sha256((root / name).read_bytes()).hexdigest()
                checksums.append(f"{digest}  {name}\n")
            (root / "SHA256SUMS").write_text("".join(checksums))

            verify = ["bash", DEPLOY / "crm.sh", "--storage-hook", hook, "verify", root]
            subprocess.run(verify, capture_output=True, check=True)
            self.assertEqual(
                json.loads((root / "request").read_text())["snapshot"],
                "test-snapshot-id",
            )
            self.assertNotEqual(
                subprocess.run(
                    ["bash", DEPLOY / "crm.sh", "verify", root], capture_output=True
                ).returncode,
                0,
            )
            provider("restore")
            request = json.loads((root / "request").read_text())
            self.assertEqual(request["source"], request["target"])
            (root / "request").unlink()
            env["MP_CRM_S3_BUCKET"] = "different"
            self.assertNotEqual(provider("restore", check=False).returncode, 0)
            target.write_text("{}\n")
            self.assertNotEqual(
                subprocess.run(verify, capture_output=True).returncode, 0
            )
            self.assertFalse((root / "request").exists())


if __name__ == "__main__":
    unittest.main()
