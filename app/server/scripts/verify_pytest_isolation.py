"""Verify that two standalone pytest processes receive isolated basetemp roots."""

import os
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

SERVER_ROOT = Path(__file__).parents[1]
RUNTIME_ROOT = SERVER_ROOT.parents[1] / ".runtime"
PROBE_TARGET = "tests/test_pytest_basetemp_probe.py"
EVIDENCE_ENV = "PYTEST_BASETEMP_EVIDENCE"
SENTINEL_CONTENT = "m02-1-isolation-sentinel"


def run_probe(evidence_path: Path) -> Path:
    """Run only the basetemp probe and return its pytest-selected root."""
    environment = os.environ | {EVIDENCE_ENV: str(evidence_path)}
    environment.pop("PYTEST_ADDOPTS", None)
    command = [sys.executable, "-m", "pytest", "-q", PROBE_TARGET]
    result = subprocess.run(  # noqa: S603 -- fixed local interpreter and test target
        command,
        cwd=SERVER_ROOT,
        env=environment,
        check=False,
        capture_output=True,
        text=True,
        timeout=30,
    )
    if result.returncode != 0:
        msg = f"pytest basetemp probe failed with exit code {result.returncode}"
        raise RuntimeError(msg)
    return Path(evidence_path.read_text(encoding="utf-8"))


def validate_created_basetemp(path: Path) -> Path:
    """Fail closed unless pytest returned this run's expected external directory."""
    runtime_root = RUNTIME_ROOT.resolve(strict=True)
    if path.is_symlink():
        msg = "pytest returned a symlink instead of a created basetemp"
        raise RuntimeError(msg)
    resolved_path = path.resolve(strict=True)
    if (
        not resolved_path.is_dir()
        or not resolved_path.name.startswith("python-pytest-")
        or resolved_path.parent != runtime_root
    ):
        msg = "pytest returned an unexpected basetemp"
        raise RuntimeError(msg)
    return resolved_path


def is_external_basetemp(path: Path) -> bool:
    """Return whether a pytest root is outside the server Docker context."""
    return path.is_relative_to(SERVER_ROOT) is False


def main() -> None:
    """Check process-level basetemp isolation and clean only created roots."""
    RUNTIME_ROOT.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(
        prefix="pytest-isolation-evidence-",
        dir=RUNTIME_ROOT,
    ) as root:
        evidence_root = Path(root)
        first_basetemp: Path | None = None
        second_basetemp: Path | None = None
        try:
            first_basetemp = validate_created_basetemp(
                run_probe(evidence_root / "first.txt"),
            )
            sentinel_path = first_basetemp / "isolation-sentinel.txt"
            sentinel_path.write_text(SENTINEL_CONTENT, encoding="utf-8")
            second_basetemp = validate_created_basetemp(
                run_probe(evidence_root / "second.txt"),
            )
            if first_basetemp == second_basetemp:
                msg = "pytest processes reused one basetemp"
                raise RuntimeError(msg)
            if not is_external_basetemp(first_basetemp) or not is_external_basetemp(
                second_basetemp,
            ):
                msg = "pytest basetemp is inside app/server"
                raise RuntimeError(msg)
            if sentinel_path.read_text(encoding="utf-8") != SENTINEL_CONTENT:
                msg = "the second pytest run changed the first basetemp"
                raise RuntimeError(msg)
            sys.stdout.write(f"first pytest basetemp: {first_basetemp}\n")
            sys.stdout.write(f"second pytest basetemp: {second_basetemp}\n")
        finally:
            if first_basetemp is not None:
                shutil.rmtree(first_basetemp)
            if second_basetemp is not None:
                shutil.rmtree(second_basetemp)


if __name__ == "__main__":
    main()
