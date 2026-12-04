"""Coordinate a provider-owned bucket snapshot with the CRM backup."""

import json
from pathlib import Path
import subprocess
import sys
from urllib.parse import urlsplit


def bucket(settings):
    env = settings["services"]["app"]["environment"]
    return {
        key: env["MP_CRM_S3_" + key.upper()] for key in ("endpoint", "bucket", "region")
    }


def validate_bucket(source):
    if not isinstance(source, dict) or set(source) != {"endpoint", "bucket", "region"}:
        raise ValueError("Invalid snapshot storage descriptor")
    if not all(isinstance(s, str) and s and s.isprintable() for s in source.values()):
        raise ValueError("Invalid snapshot storage descriptor")
    endpoint = urlsplit(source["endpoint"])
    if (
        endpoint.scheme not in {"https", "http"}
        or not endpoint.hostname
        or endpoint.username is not None
        or endpoint.password is not None
        or endpoint.query
        or endpoint.fragment
        or "/" in source["bucket"]
    ):
        raise ValueError("Invalid snapshot bucket or endpoint")


def check_id(value):
    if (
        not isinstance(value, str)
        or not 1 <= len(value) <= 1024
        or not value.isprintable()
        or value != value.strip()
    ):
        raise ValueError(
            "The storage hook must return one immutable snapshot identifier"
        )


def coordinate(action, hook, record):
    if action == "backup":
        source = bucket(json.load(sys.stdin))
        payload = {"source": source}
    else:
        payload = json.loads(record.read_text())
        if not isinstance(payload, dict) or set(payload) != {"source", "snapshot"}:
            raise ValueError("Invalid storage snapshot record")
        source = payload["source"]
        check_id(payload["snapshot"])
    validate_bucket(source)

    if action == "restore":
        target = bucket(json.load(sys.stdin))
        validate_bucket(target)
        # Blob rows persist a hash of the exact configured endpoint and bucket.
        # The provider hook must isolate the destination using routing/account
        # boundaries while preserving these logical names for the application.
        if any(source[key] != target[key] for key in ("bucket", "endpoint")):
            raise ValueError(
                "Recover S3 using the original logical endpoint and bucket in an isolated storage environment"
            )
        payload["target"] = target

    result = subprocess.run(
        [hook, action],
        input=json.dumps(payload).encode(),
        stdout=subprocess.PIPE if action == "backup" else subprocess.DEVNULL,
        check=False,
    )
    if result.returncode:
        raise ValueError(f"Provider storage hook failed during {action}")
    if action == "backup":
        snapshot = result.stdout.decode().removesuffix("\n")
        check_id(snapshot)
        payload["snapshot"] = snapshot
        with record.open("x") as output:
            json.dump(payload, output)
            output.write("\n")


if __name__ == "__main__":
    try:
        action, hook, record = sys.argv[1:]
        if action not in {"backup", "verify", "restore"}:
            raise ValueError("Unknown storage snapshot operation")
        coordinate(action, hook, Path(record))
    except (OSError, ValueError, KeyError, TypeError) as error:
        sys.exit(f"Storage snapshot failed: {error}")
