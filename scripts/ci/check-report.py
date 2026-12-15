"""Verify exact JUnit file coverage for required Node and Vitest runs."""

import sys
import xml.etree.ElementTree as ET
from pathlib import Path


report, runner, *files = sys.argv[1:]
cases = ET.parse(report).findall(".//testcase")
skipped = [case.get("name") for case in cases if case.find("skipped") is not None]
if not cases or skipped:
    sys.exit(f"Mandatory selection: {len(cases)} cases, skipped {skipped}")
if any(case.find("failure") is not None or case.find("error") is not None for case in cases):
    sys.exit("Mandatory selection includes failed cases")

# Node records the absolute source path. Vitest identifies each suite by
# the test path relative to the frontend workspace.
attribute = {"node": "file", "vitest": "classname"}[runner]
workspace = Path("mp-frontend") if runner == "vitest" else Path(".")
planned = {(workspace / file).resolve() for file in files}
observed = {(workspace / case.attrib[attribute]).resolve() for case in cases}
if len(planned) != len(files) or planned != observed:
    sys.exit(f"{runner} coverage mismatch: missing {planned - observed}, "
             f"unexpected {observed - planned}, duplicates {len(files) - len(planned)}")
