"""Check concurrent Mio Diary capture against an independent serial-state model.

Run ``python tools/stress_diary_capture.py --seconds 60 --seed 20261208``.
A failure prints its case seed; replay it with ``--seed SEED --cases 1``.
Cases exercise cooldowns, deduplication, Bot/session isolation and SQLite reloads.
Generation, media and delivery transports are replaced by offline fixtures;
attempted network requests fail. Only temporary databases are created.
This does not test receipt eviction, platform delivery or OS process termination.
"""

from __future__ import annotations

import argparse
import asyncio
import copy
import itertools
import json
import math
import random
import sys
import tempfile
import time
import traceback
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from types import SimpleNamespace

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "clients" / "astrbot_plugin_mio_diary"))
import core.service as service_module  # noqa: E402
from core.protocol import END, START, parse_blocks  # noqa: E402
from core.service import DiaryService  # noqa: E402

PREFIX = "<Tag>persona-is-preserved</Tag> [options] A [portrait] stable"


class Event:
    role = "admin"

    def __init__(self, session, message, media_failure=False):
        self.unified_msg_origin, self.bot = session
        self.message_obj = SimpleNamespace(message_id=message)
        self.media_failure = media_failure

    def get_self_id(self):
        return self.bot

    def get_platform_name(self):
        return "aiocqhttp"

    def get_sender_id(self):
        return "20001"

    def get_sender_name(self):
        return "offline-member"


class NoTransport:
    async def request(self, *args, **kwargs):
        raise AssertionError("Capture-only soak attempted transport")

    async def close(self):
        pass


class FakeMedia:
    async def collect(self, event, *args):
        await asyncio.sleep(0)
        if event.media_failure:
            raise ValueError("offline media fault")
        return []

    async def close(self):
        pass


@dataclass
class SessionModel:
    panels: list = field(default_factory=list)
    next_number: int = 1
    turns: int = 0
    turn_messages: set = field(default_factory=set)
    capture_messages: set = field(default_factory=set)
    feedback: int = 0
    last_time: float | None = None
    last_turn: int = -100000


class Case:
    def __init__(self, seed, directory):
        self.seed = seed
        self.rng = random.Random(seed)
        self.directory = directory
        self.now = 1_000_000.0
        self.interval = self.rng.choice((0, 2, 5))
        self.turn_interval = self.rng.choice((0, 1, 3))
        self.cap = self.rng.randint(1, 6)
        self.models = {}
        self.trace = []
        self.stats = Counter()
        self.serial = 0
        self.service = None
        self.sessions = [
            ("offline:GroupMessage:42", "10001"),
            ("offline:GroupMessage:42", "10002"),
            ("offline:GroupMessage:43", "10001"),
        ]
        self.messages = {session: set() for session in self.sessions}
        self.rejected_receipts = set()
        self.clock = SimpleNamespace(time=lambda: self.now)
        self.config = {
            "mio": {"token_env": "", "token": ""},
            "capture": {
                "min_interval_seconds": self.interval,
                "min_turns_between_records": self.turn_interval,
                "max_draft_panels": self.cap,
                "auto_generate_threshold": 0,
                "allow_ai_trigger": False,
                "generation_mode": "batch",
                "blocked_keywords": ["PROHIBITED_FIXTURE"],
            },
        }

    async def open(self):
        self.service = DiaryService(
            SimpleNamespace(persona_manager=None), self.config, self.directory
        )
        await self.service.client.close()
        await self.service.media.close()
        self.service.client = NoTransport()
        self.service.media = FakeMedia()
        self.service.delivery = NoTransport()
        await self.service.initialize()
        assert not self.service.tasks, "Capture-only reload unexpectedly scheduled computation"

    def operation(self, kind="capture", session=None, message=None, mode="valid"):
        self.serial += 1
        session = session or self.rng.choice(self.sessions)
        message = message or f"fixture-{self.serial}"
        if kind == "capture":
            self.messages[session].add(message)
        payload = {
            "title": f"frame-{self.seed}-{self.serial}",
            "prompt": f"Offline visual description {self.serial}",
            "dialogues": [{"speaker": "actor", "text": "fixture dialogue", "kind": "speech"}],
            "refs": {},
        }
        op = {
            "id": self.serial,
            "kind": kind,
            "session": session,
            "message": message,
            "payload": payload,
            "valid": True,
            "worthy": True,
            "refs": [],
            "media_failure": mode == "media_failure",
        }
        if mode == "ignored":
            payload["worthy"] = False
            op["worthy"] = False
        elif mode == "drift":
            payload["worthy"] = "true"
            payload["refs"] = {"use_sender_avatar": "false"}
        elif mode == "stale":
            payload["prompt"] += " refer_image(99999)"
            op["refs"] = [99999]
        elif mode == "prior":
            available = self.models.get(session, SessionModel()).panels
            number = self.rng.choice(available)["number"] if available else 99999
            payload["refs"]["ref_panels"] = [str(number)]
            op["refs"] = [number]
        elif mode == "bad_keyword":
            payload["prompt"] += " PROHIBITED_FIXTURE"
            op["valid"] = False
        elif mode == "bad_field":
            field = self.rng.randrange(8)
            if field == 0:
                payload["prompt"] = ["wrong type"]
            elif field == 1:
                payload["worthy"] = 1
            elif field == 2:
                payload["dialogues"] = {"text": "wrong container"}
            elif field == 3:
                payload["refs"] = {"referer_qqs": ["\uff11\uff12\uff13"]}
            elif field == 4:
                payload["refs"] = {"ref_panels": [True]}
            elif field == 5:
                payload["refs"] = {"url": "https://offline.invalid/image"}
            elif field == 6:
                payload["dialogues"][0]["speaker"] = ["wrong type"]
            else:
                payload["dialogues"][0]["kind"] = "unsupported"
            op["valid"] = False
        elif mode == "bad_history":
            payload["refs"] = {"ref_history_ids": ["h_99999"]}
            op["valid"] = False
        elif mode == "marker":
            payload["prompt"] += START + "hidden" + END
            op["valid"] = False
        if kind == "remove":
            available = self.models.get(session, SessionModel()).panels
            op["number"] = self.rng.choice(available)["number"] if available else 99999
        return op

    def apply_model(self, models, op):
        state = models.setdefault(op["session"], SessionModel())
        kind, message = op["kind"], op["message"]
        if kind == "request":
            if message not in state.turn_messages:
                state.turns += 1
                state.turn_messages.add(message)
            seconds = (
                0
                if state.last_time is None
                else max(0, math.ceil(state.last_time + self.interval - self.now))
            )
            turns = max(0, state.last_turn + self.turn_interval - state.turns)
            result = (
                "request",
                len(state.panels),
                tuple((p["number"], p["title"]) for p in state.panels),
                seconds,
                turns,
                state.feedback,
            )
            state.feedback = 0
            return result
        if kind == "protocol_error":
            state.feedback += 1
            return "protocol_error"
        if kind == "clear":
            state.panels = []
            state.next_number = 1
            return "removed"
        if kind == "remove":
            number = op["number"]
            if not any(p["number"] == number for p in state.panels) or any(
                number in p["refs"] for p in state.panels
            ):
                return "not_removed"
            state.panels = [p for p in state.panels if p["number"] != number]
            return "removed"
        if message in state.capture_messages:
            return "duplicate"
        available = {p["number"] for p in state.panels}
        refs_valid = all(n in available and n < state.next_number for n in op["refs"])
        if not op["valid"] or not refs_valid:
            state.feedback += 1
            return "rejected"
        if not op["worthy"]:
            return "ignored"
        cooled = state.last_time is None or (
            self.now - state.last_time >= self.interval
            and state.turns - state.last_turn >= self.turn_interval
        )
        if not cooled or len(state.panels) >= self.cap or op["media_failure"]:
            state.feedback += 1
            return "rejected"
        state.panels.append(
            {
                "number": state.next_number,
                "title": op["payload"]["title"],
                "prompt": op["payload"]["prompt"],
                "refs": op["refs"],
            }
        )
        state.next_number += 1
        state.capture_messages.add(message)
        state.last_time, state.last_turn = self.now, state.turns
        return "accepted"

    async def execute(self, op):
        event = Event(op["session"], op["message"], op["media_failure"])
        if op["kind"] == "request":
            text = await self.service.request_context(event, None)
            data = json.loads(text[text.index("{") :])
            return (
                "request",
                data["draft_count"],
                tuple((p["number"], p["title"]) for p in data["panels"]),
                data["cooldown_seconds"],
                data["cooldown_turns"],
                len(data["feedback"]),
            )
        if op["kind"] == "protocol_error":
            raw = PREFIX + START + '{"prompt":' + (END if op["id"] % 2 else "")
            visible, payloads, errors = parse_blocks(raw)
            assert visible == PREFIX and not payloads and len(errors) == 1
            await self.service.feedback(event, errors[0])
            return "protocol_error"
        if op["kind"] in {"clear", "remove"}:
            result = await self.service.remove(event, op.get("number"))
            return "removed" if result.startswith("\u5df2\u5220\u9664") else "not_removed"
        result = await self.service.capture(event, copy.deepcopy(op["payload"]))
        if result == "\u5df2\u8bb0\u5f55":
            return "accepted"
        if "\u91cd\u590d\u4e8b\u4ef6" in result:
            return "duplicate"
        return "ignored" if result == "" else "rejected"

    async def journal_matches(self, models):
        actual = {
            (state["umo"], state["self_id"]): state for _, state in await self.service.store.all()
        }
        if set(actual) != set(models):
            return False
        for key, model in models.items():
            state = actual[key]
            panels = [
                {
                    "number": p["number"],
                    "title": p["title"],
                    "prompt": p["prompt"],
                    "refs": p["refs"]["ref_panels"],
                }
                for p in state["panels"]
            ]
            if (
                panels != model.panels
                or state["turn"] != model.turns
                or state["next_number"] != model.next_number
            ):
                return False
            if len(state["pending_feedback"]) != model.feedback:
                return False
            if model.last_time is not None and (
                state["last_record"] != model.last_time
                or state["last_record_turn"] != model.last_turn
            ):
                return False
        return True

    async def batch(self, ops):
        self.stats["operations"] += len(ops)
        self.stats["parallel_groups"] += len(ops) > 1
        before = copy.deepcopy(self.models)
        results = await asyncio.wait_for(
            asyncio.gather(*(self.execute(op) for op in ops)), timeout=5
        )
        self.trace.append(
            {
                "ops": [(op["id"], op["kind"], self.sessions.index(op["session"])) for op in ops],
                "results": results,
            }
        )
        for order in itertools.permutations(range(len(ops))):
            candidate = copy.deepcopy(before)
            expected = [None] * len(ops)
            for idx in order:
                expected[idx] = self.apply_model(candidate, ops[idx])
            if expected == results and await self.journal_matches(candidate):
                self.models = candidate
                for op, result in zip(ops, results):
                    receipt = (op["session"], op["message"])
                    if result == "rejected":
                        self.rejected_receipts.add(receipt)
                    elif result == "accepted" and receipt in self.rejected_receipts:
                        self.rejected_receipts.remove(receipt)
                        self.stats["recovered_rejections"] += 1
                self.stats.update(
                    result if isinstance(result, str) else "request" for result in results
                )
                return
        raise AssertionError(
            "Concurrent capture/journal result has no legal reference-model serialization"
        )

    async def run(self):
        await self.open()
        try:
            first = self.sessions[0]
            # A rejected first attempt must leave the same message ID reusable.
            await self.batch(
                [self.operation(session=first, message="durable", mode="media_failure")]
            )
            await self.batch([self.operation(session=first, message="durable")])
            await self.batch([self.operation(session=first, message="durable") for _ in range(4)])
            await self.batch(
                [self.operation("request", session=first, message="same-turn") for _ in range(4)]
            )
            await self.batch([self.operation("clear", session=first)])
            await self.batch([self.operation(session=first, message="durable")])
            await self.batch(
                [
                    self.operation(session=session, message="durable")
                    for session in self.sessions[1:]
                ]
            )
            for _ in range(self.rng.randint(35, 65)):
                self.now += self.rng.choice((0, 1, 3, 7))
                # Consume feedback before the documented bounded journal can evict it.
                pending = [key for key, value in self.models.items() if value.feedback > 7]
                if pending:
                    ops = [self.operation("request", session=key) for key in pending]
                else:
                    ops = []
                    for _ in range(self.rng.randint(1, 4)):
                        kind = self.rng.choices(
                            ("capture", "request", "clear", "remove", "protocol_error"),
                            (53, 28, 7, 5, 7),
                        )[0]
                        session = self.rng.choice(self.sessions)
                        known = sorted(self.messages[session])
                        message = (
                            self.rng.choice(known) if known and self.rng.random() < 0.22 else None
                        )
                        mode = self.rng.choice(
                            (
                                "valid",
                                "valid",
                                "drift",
                                "ignored",
                                "stale",
                                "prior",
                                "bad_field",
                                "bad_keyword",
                                "bad_history",
                                "marker",
                                "media_failure",
                            )
                        )
                        ops.append(
                            self.operation(kind, session=session, message=message, mode=mode)
                        )
                await self.batch(ops)
                if self.rng.random() < 0.1:
                    await self.service.close()
                    await self.open()
                    assert await self.journal_matches(self.models), (
                        "reload changed the accepted journal"
                    )
                    self.stats["reloads"] += 1
            for session in self.sessions:
                await self.batch([self.operation("request", session=session)])
                await self.batch([self.operation("request", session=session)])
            self.stats["cases"] += 1
            return self.stats
        except BaseException:
            print(
                json.dumps(
                    {
                        "failure_seed": self.seed,
                        "replay": f'python "{Path(__file__)}" --seconds 20 --seed {self.seed} --cases 1',
                        "interval": self.interval,
                        "turn_interval": self.turn_interval,
                        "draft_cap": self.cap,
                        "trace_tail": self.trace[-12:],
                    },
                    ensure_ascii=True,
                ),
                file=sys.stderr,
                flush=True,
            )
            raise
        finally:
            await self.service.close()


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=float, default=60)
    parser.add_argument("--seed", type=int, default=20261208)
    parser.add_argument("--cases", type=int)
    args = parser.parse_args()
    if (
        not math.isfinite(args.seconds)
        or args.seconds <= 0
        or (args.cases is not None and args.cases <= 0)
    ):
        parser.error("seconds/cases must be positive and seconds finite")
    started = last_report = time.monotonic()
    totals = Counter()
    previous_time = service_module.time
    try:
        while (not totals["cases"] or time.monotonic() - started < args.seconds) and (
            args.cases is None or totals["cases"] < args.cases
        ):
            seed = args.seed + totals["cases"]
            with tempfile.TemporaryDirectory(prefix="mio-capture-soak-") as directory:
                case = Case(seed, Path(directory))
                service_module.time = case.clock
                totals.update(await case.run())
            now = time.monotonic()
            if now - last_report >= 5:
                print(
                    f"progress elapsed={now - started:.1f}s seed={seed} {dict(sorted(totals.items()))}",
                    flush=True,
                )
                last_report = now
    finally:
        service_module.time = previous_time
    print(
        f"PASS elapsed={time.monotonic() - started:.1f}s {dict(sorted(totals.items()))}", flush=True
    )


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
