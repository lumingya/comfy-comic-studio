"""Run unittest with per-test setup, body and cleanup timings.

Examples (from the repository root):
    python tools/profile_tests.py tests.test_jobs --top 10
    python tools/profile_tests.py --discover server/tests --match test_backup --json timings.json

Discovery and class/module fixtures are included in the run summary, outside individual timings.
Only test identifiers, phases and durations are written to JSON; failure details stay on stderr.
"""

from __future__ import annotations

import argparse
import json
import sys
import time
import unittest
from collections.abc import Iterator
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PHASES = {
    "_callSetUp": "setup",
    "_callTestMethod": "body",
    "_callTearDown": "teardown",
    "doCleanups": "cleanup",
}


def cases(suite: unittest.TestSuite) -> Iterator[unittest.TestCase]:
    for test in suite:
        if isinstance(test, unittest.TestSuite):
            yield from cases(test)
        else:
            yield test


class TimedResult(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.timings: list[dict] = []

    def startTest(self, test):
        super().startTest(test)
        self._started = time.perf_counter()
        self._phases = dict.fromkeys(PHASES.values(), 0.0)
        self._restore = {}
        for name, phase in PHASES.items():
            original = getattr(test, name)
            self._restore[name] = (name in test.__dict__, original)

            def timed(*args, _method=original, _phase=phase, **kwargs):
                started = time.perf_counter()
                try:
                    return _method(*args, **kwargs)
                finally:
                    self._phases[_phase] += time.perf_counter() - started

            setattr(test, name, timed)

    def stopTest(self, test):
        self.timings.append(
            {"test": test.id(), "seconds": time.perf_counter() - self._started, **self._phases}
        )
        for name, (existed, original) in self._restore.items():
            if existed:
                setattr(test, name, original)
            else:
                delattr(test, name)
        super().stopTest(test)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("tests", nargs="*", help="unittest module, class or method names")
    parser.add_argument("--discover", type=Path, help="discover tests under this directory")
    parser.add_argument("--top-level", type=Path, default=ROOT / "server")
    parser.add_argument("--pattern", default="test_*.py", help="discovery filename pattern")
    parser.add_argument("--match", action="append", default=[], help="test ID substring (OR)")
    parser.add_argument("--top", type=int, default=20, help="number of slow tests to print")
    parser.add_argument("--json", type=Path, help="write all per-test timings as JSON")
    args = parser.parse_args()
    if args.tests and args.discover:
        parser.error("choose test names or --discover")
    if args.top < 1:
        parser.error("--top must be positive")
    sys.path.insert(0, str(args.top_level.resolve()))
    loader = unittest.TestLoader()
    started = time.perf_counter()
    suite = (
        loader.loadTestsFromNames(args.tests)
        if args.tests
        else loader.discover(
            str((args.discover or ROOT / "server/tests").resolve()),
            pattern=args.pattern,
            top_level_dir=str(args.top_level.resolve()),
        )
    )
    if args.match:
        suite = unittest.TestSuite(
            test for test in cases(suite) if any(text in test.id() for text in args.match)
        )
        if not suite.countTestCases():
            parser.error("no tests match --match")
    discovery_seconds = time.perf_counter() - started
    runner = unittest.TextTestRunner(resultclass=TimedResult, verbosity=1)
    started = time.perf_counter()
    result = runner.run(suite)
    run_seconds = time.perf_counter() - started
    ordered = sorted(result.timings, key=lambda row: row["seconds"], reverse=True)
    report = {
        "tests": result.testsRun,
        "successful": result.wasSuccessful(),
        "discovery_seconds": discovery_seconds,
        "run_seconds": run_seconds,
        "outside_tests_seconds": max(0, run_seconds - sum(row["seconds"] for row in ordered)),
        "timings": ordered,
    }
    print(
        f"\n{result.testsRun} tests: discovery {discovery_seconds:.3f}s, "
        f"run {run_seconds:.3f}s, outside tests {report['outside_tests_seconds']:.3f}s"
    )
    print("total(s) setup(s) body(s) teardown(s) cleanup(s) test")
    for row in ordered[: args.top]:
        print(
            f"{row['seconds']:8.3f} {row['setup']:8.3f} {row['body']:7.3f} "
            f"{row['teardown']:11.3f} {row['cleanup']:10.3f} {row['test']}"
        )
    if args.json:
        args.json.parent.mkdir(parents=True, exist_ok=True)
        args.json.write_text(json.dumps(report, indent=2), encoding="utf-8")
    return int(not result.wasSuccessful())


if __name__ == "__main__":
    raise SystemExit(main())
