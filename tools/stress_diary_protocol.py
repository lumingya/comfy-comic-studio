"""Fuzz Mio Diary protocol boundaries against independently authored known spans.

Run ``python tools/stress_diary_protocol.py --seconds 60 --seed 20261208``.
A failure prints its case seed; replay it with ``--seed SEED --cases 1``.
Cases cover malformed blocks, Unicode/persona text, multipart history and role
isolation. Ambiguous truncated tails assert fail-closed privacy only.
No network, credentials, chat platform or workspace data are accessed.
"""

from __future__ import annotations

import argparse
import copy
import hashlib
import importlib.util
import json
import math
import random
import sys
import time
import traceback
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
PROTOCOL_PATH = ROOT / "clients" / "astrbot_plugin_mio_diary" / "core" / "protocol.py"
PROTOCOL_SHA = hashlib.sha256(PROTOCOL_PATH.read_bytes()).hexdigest()
sys.dont_write_bytecode = True
SPEC = importlib.util.spec_from_file_location("boundary_soak_protocol", PROTOCOL_PATH)
protocol = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(protocol)
START, END = protocol.START, protocol.END
PERSONA = (
    "小鹿说：提示词是：月光。<Tag>原有人设防线</Tag>",
    "gal（无图）【选项】A.等待 B.出门【属性面板】心情=平静",
    "【立绘】其他插件正文【/立绘】她没有改变口吻。",
    "Unicode: 雨音・カナ・한글・🌦️・é・e\u0301，路径 C:\\scene\\。",
    "\n```text\n保留原正文缩进\n  ordinary => [value]\n```\n",
    '\t正文中的引号 " ，反斜杠 \\ ，转义样式 \\" 没有协议意义。\n',
)


def text_fields(parts):
    fields = []
    for part in parts:
        if "text" in part:
            fields.append(part["text"])
        elif isinstance(part.get("data"), dict) and "text" in part["data"]:
            fields.append(part["data"]["text"])
    return "".join(fields)


class Case:
    def __init__(self, seed):
        self.seed = seed
        self.rng = random.Random(seed)
        self.stats = Counter(cases=1)
        self.nonces = []
        self.kinds = []
        self.cuts = []

    def persona(self):
        # Non-whitespace sentinels keep the exact-span assertions independent of
        # the public sanitizer's existing trim-at-the-outer-edges behavior.
        return "⟪" + "".join(self.rng.choices(PERSONA, k=self.rng.randint(1, 3))) + "⟫"

    def block(self, number):
        nonce = f"ARCHIVE_PRIVATE_{self.seed}_{number}_END"
        self.nonces.append(nonce)
        value = {
            "worthy": True,
            "title": f"Synthetic frame {number}",
            "prompt": f'{nonce}: 少女看向窗边，手里是带引号的 "纸伞"。路径 C:\\scene\\，结尾\\。\n```json\nnot a fence boundary\n```',
            "dialogues": [{"speaker": "角色", "text": "雨停了。", "kind": "speech"}],
            "refs": {
                "use_sender_avatar": False,
                "use_bot_avatar": False,
                "referer_qqs": ["12345"],
                "message_image_sources": ["current_message"],
                "ref_panels": [1, 2],
                "ref_history_ids": ["h_01"],
            },
            "trigger_generate": False,
        }
        expected = copy.deepcopy(value)
        # The accepted protocol deliberately ignores extra metadata, while these
        # JSON strings exercise delimiters, escapes, and fences inside a block.
        value["ignored_metadata"] = self.rng.choice(
            (
                START + "quoted nested opener " + END + " private tail",
                END + ' escaped quote \\" then ' + START,
                "```json\\n" + END + "\\n```" + START,
            )
        )
        kind = self.rng.choice(
            (
                "valid",
                "valid",
                "valid",
                "trailing_comma",
                "missing_comma",
                "bad_literal",
                "leading_token",
                "invalid_escape",
                "single_quoted",
                "broken_double_quote",
                "broken_single_quote",
                "bad_fence",
                "authored_marker",
                "invalid_field",
            )
        )
        raw = json.dumps(value, ensure_ascii=self.rng.choice((True, False)))
        if kind == "trailing_comma":
            raw = raw[:-1] + ",}"
        elif kind == "missing_comma":
            raw = '{"prompt":' + json.dumps(value["prompt"]) + ' "title":"bad"}'
        elif kind == "bad_literal":
            raw = '{"prompt":' + json.dumps(value["prompt"]) + ',"worthy":tru}'
        elif kind == "leading_token":
            raw = "INVALID_BALANCED_TOKEN " + raw
        elif kind == "invalid_escape":
            raw = '{"prompt":"' + nonce + '\\q"}'
        elif kind == "single_quoted":
            raw = (
                "{'prompt': '"
                + nonce
                + " \\'literal quote\\' "
                + START
                + " nested "
                + END
                + " tail'}"
            )
        elif kind == "bad_fence":
            raw = "```yaml\n" + raw + "\n```"
        elif kind == "broken_double_quote":
            raw = '{"prompt":"bad "Oops ' + END + " " + nonce + '"}'
        elif kind == "broken_single_quote":
            raw = "{'prompt':'don't " + END + " " + nonce + "'}"
        elif kind == "authored_marker":
            value["prompt"] += START + "must stay private " + END
            raw = json.dumps(value, ensure_ascii=False)
        elif kind == "invalid_field":
            value["refs"]["ref_panels"] = [True]
            raw = json.dumps(value, ensure_ascii=False)
        if kind != "bad_fence" and self.rng.random() < 0.5:
            raw = self.rng.choice(("```json\n", "```\n")) + raw + "\n```"
        self.kinds.append(kind)
        self.stats[f"block_{kind}"] += 1
        self.stats["blocks"] += 1
        return START + raw + END, expected if kind == "valid" else None

    def assert_private(self, visible):
        assert START not in visible and END not in visible, (
            "archive delimiter escaped into visible text"
        )
        assert not any(nonce in visible for nonce in self.nonces), "private archive nonce escaped"

    def history(self, stream, expected=None):
        boundaries = range(1, len(stream))
        self.cuts = sorted(
            self.rng.sample(boundaries, min(self.rng.randint(1, 20), len(stream) - 1))
        )
        chunks = [
            stream[left:right] for left, right in zip([0] + self.cuts, self.cuts + [len(stream)])
        ]
        parts = []
        nontext = []
        for idx, chunk in enumerate(chunks):
            if self.rng.choice((True, False)):
                parts.append({"type": "text", "text": chunk, "unchanged_metadata": idx})
            else:
                parts.append({"type": "text", "data": {"text": chunk, "language": "fixture"}})
            if self.rng.random() < 0.35:
                nontext.append(len(parts))
                parts.append(
                    {"type": "image_url", "image_url": {"url": f"data:image/png;fixture,{idx}"}}
                )
        history = [
            {"role": "assistant", "content": stream},
            {"role": "assistant", "content": parts},
            {"role": "user", "content": copy.deepcopy(parts)},
            {"role": "tool", "content": stream, "tool_call_id": "fixture-call"},
            {"role": "system", "content": "Persona supplied this literally: " + stream},
        ]
        before = copy.deepcopy(history)
        req = SimpleNamespace(
            contexts=history,
            conversation=SimpleNamespace(history=json.dumps(history, ensure_ascii=False)),
        )
        protocol.clean_history(req)
        for cleaned in (req.contexts, json.loads(req.conversation.history)):
            if expected is not None:
                assert cleaned[0]["content"] == expected, (
                    "single-string assistant history changed outside known spans"
                )
                assert text_fields(cleaned[1]["content"]) == expected, (
                    "multipart assistant boundary mismatch"
                )
            assert len(cleaned[1]["content"]) == len(parts), (
                "multipart parts were removed or inserted"
            )
            for idx in nontext:
                assert cleaned[1]["content"][idx] == before[1]["content"][idx], (
                    "non-text part changed"
                )
            assert cleaned[2:] == before[2:], "user/tool/system history was modified"
            self.assert_private(cleaned[0]["content"])
            self.assert_private(text_fields(cleaned[1]["content"]))
        assert history == before, "cleaning mutated the caller's original history"
        # Exercise the alternate serialized-context/list-conversation shapes too.
        alternate = SimpleNamespace(
            contexts=json.dumps(before), conversation=SimpleNamespace(history=before)
        )
        protocol.clean_history(alternate)
        if expected is not None:
            assert json.loads(alternate.contexts)[0]["content"] == expected
            assert alternate.conversation.history[0]["content"] == expected
        else:
            self.assert_private(json.loads(alternate.contexts)[0]["content"])
            self.assert_private(alternate.conversation.history[0]["content"])
        assert alternate.conversation.history[2:] == before[2:]
        self.stats["history_parts"] += len(parts)
        self.stats["history_records"] += 20

    def run(self):
        try:
            stream_parts = [self.persona()]
            visible_parts = [stream_parts[0]]
            payloads = []
            block_count = self.rng.randint(0, 4)
            for number in range(block_count):
                block, payload = self.block(number)
                outside = self.persona()
                stream_parts.extend((block, outside))
                visible_parts.append(outside)
                if payload is not None:
                    payloads.append(payload)
            stream = "".join(stream_parts)
            expected = "".join(visible_parts)
            visible, parsed, errors = protocol.parse_blocks(stream)
            assert visible == expected, "balanced block swallowed or changed authored outside text"
            assert parsed == payloads, (
                "known valid blocks were swallowed, merged, or decoded incorrectly"
            )
            assert len(errors) == block_count - len(payloads), "invalid blocks were merged or lost"
            assert protocol.strip_blocks(stream) == expected, "strip/parser boundaries disagree"
            self.assert_private(visible)
            self.stats["valid_payloads"] += len(parsed)
            self.stats["rejected_blocks"] += len(errors)
            self.stats["visible_characters"] += len(expected)
            self.history(stream, expected)
            # An unclosed JSON quote makes later apparent closers ambiguous. Only
            # fail-closed privacy and caller-role isolation are asserted for this tail.
            if self.rng.random() < 0.4:
                nonce = f"AMBIGUOUS_PRIVATE_{self.seed}"
                self.nonces.append(nonce)
                quote = self.rng.choice(('"', "'"))
                ambiguous = self.persona() + START + '{"prompt":' + quote + nonce
                ambiguous += self.rng.choice(("\\" + quote + " ", "\\\\ ", " newline\n"))
                ambiguous += END + "still private " + nonce + START + END
                hidden, extracted, failures = protocol.parse_blocks(ambiguous)
                self.assert_private(hidden)
                assert not extracted and failures, "ambiguous malformed tail was accepted"
                self.history(ambiguous)
                self.stats["ambiguous_tails"] += 1
            return self.stats
        except BaseException as exc:
            print(
                json.dumps(
                    {
                        "failure_seed": self.seed,
                        "replay": f'python "{Path(__file__)}" --seconds 20 --seed {self.seed} --cases 1',
                        "blocks": self.kinds,
                        "multipart_cuts": self.cuts,
                        "failure": f"{type(exc).__name__}: {exc}",
                    },
                    ensure_ascii=True,
                ),
                file=sys.stderr,
                flush=True,
            )
            raise


def main():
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
    print(
        f"Boundary soak seed={args.seed} protocol_sha256={PROTOCOL_SHA} "
        f"script_sha256={hashlib.sha256(Path(__file__).read_bytes()).hexdigest()}",
        flush=True,
    )
    while (not totals["cases"] or time.monotonic() - started < args.seconds) and (
        args.cases is None or totals["cases"] < args.cases
    ):
        seed = args.seed + totals["cases"]
        totals.update(Case(seed).run())
        now = time.monotonic()
        if now - last_report >= 5:
            print(
                f"progress elapsed={now - started:.1f}s seed={seed} {dict(sorted(totals.items()))}",
                flush=True,
            )
            last_report = now
    print(
        f"PASS elapsed={time.monotonic() - started:.1f}s {dict(sorted(totals.items()))}", flush=True
    )


if __name__ == "__main__":
    try:
        main()
    except Exception:
        traceback.print_exc()
        raise SystemExit(1)
