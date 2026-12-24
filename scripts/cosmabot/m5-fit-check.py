"""16 GB fit check for docs/cosmabot/m5-gate-runbook.md (build template section 3.9).

Runs only the MedGemma 2 E4B accessibility-tree arm of the eval harness on the in-repo
synthetic episodes, and samples model size and swap while it runs. Never pulls a model.

  uv run python scripts/cosmabot/m5-fit-check.py --tag TAG --out fit-check.json
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import threading
import urllib.request
from pathlib import Path
from typing import Any

from cosmas_os.application.ticket_transport.fake_source import (
    FakeTicketHttpServer,
    FakeTicketSource,
)
from cosmas_os.eval_harness.arms import LoopbackHttpModelBackend, build_loopback_opener
from cosmas_os.eval_harness.runner import load_eval_dataset, score_arm

GPU_LIMIT_MB = 10_700
MAX_MODEL_BYTES = 7.5e9
MAX_MEDIAN_MS = 3_000.0


def parse_swap_used_mib(text: str) -> float:
    match = re.search(r"used = ([\d.]+)([KMG])", text)
    if not match:
        raise ValueError("swap usage not readable")
    return float(match[1]) * {"K": 1 / 1024, "M": 1.0, "G": 1024.0}[match[2]]


def sysctl(name: str) -> str:
    return subprocess.run(["/usr/sbin/sysctl", "-n", name], check=True, capture_output=True, text=True).stdout.strip()


def verdict(
    *, samples: list[dict[str, Any]], tag: str, limit_mb: int, quantization: str, metrics: dict[str, Any]
) -> dict[str, Any]:
    """Pass only when every line was measured and every line holds."""
    sizes = [m["size"] for s in samples for m in s["loaded"] if m["name"] == tag]
    others = sorted({m["name"] for s in samples for m in s["loaded"] if m["name"] != tag})
    swaps = [s["swap_mib"] for s in samples]
    peak = max(sizes, default=0)
    checks = {
        "gpu_limit_was_set": limit_mb == GPU_LIMIT_MB,
        "model_is_4_bit": bool(re.search(r"(?:Q|int)4", quantization, re.IGNORECASE)),
        "model_size_was_seen": peak > 0,
        "only_this_model_was_loaded": not others,
        "peak_at_most_7_5_gb": 0 < peak <= MAX_MODEL_BYTES,
        "swap_did_not_grow": len(swaps) > 1 and max(swaps) <= swaps[0],
        "median_at_most_3_s": metrics["replies_total"] > 0 and metrics["latency_p50_ms"] <= MAX_MEDIAN_MS,
    }
    return {
        "pass": all(checks.values()),
        "checks": checks,
        "peak_model_gb": round(peak / 1e9, 2),
        "swap_mib": {"before": swaps[0], "peak": max(swaps), "after": swaps[-1]} if swaps else None,
        "median_ms": metrics["latency_p50_ms"],
        # Reply quality is E1's question, so it is reported here but does not decide the fit.
        "bad_reply_rate": metrics["bad_reply_rate"],
        "gpu_limit_mb": limit_mb,
        "quantization": quantization,
        "other_models_loaded": others,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--base-url", default="http://127.0.0.1:11434")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()

    backend = LoopbackHttpModelBackend(
        model_seat="medgemma-2-e4b", provider="ollama", model_tag=args.tag, base_url=args.base_url
    )
    opener = build_loopback_opener()

    def ask(path: str, body: dict[str, str] | None = None) -> dict[str, Any]:
        data = json.dumps(body).encode() if body else None
        request = urllib.request.Request(args.base_url + path, data, {"Content-Type": "application/json"})
        with opener.open(request, timeout=30) as reply:
            return json.load(reply)

    def sample() -> dict[str, Any]:
        loaded = ask("/api/ps").get("models") or []
        keys = ("name", "size", "size_vram", "context_length")
        return {
            "swap_mib": parse_swap_used_mib(sysctl("vm.swapusage")),
            "loaded": [{key: model.get(key) for key in keys} for model in loaded],
        }

    details = ask("/api/show", {"model": args.tag}).get("details") or {}
    limit_mb = int(sysctl("iogpu.wired_limit_mb"))
    episodes, _ = load_eval_dataset()
    samples = [sample()]
    if samples[0]["loaded"]:
        parser.error("a model is already loaded; restart the model service first, so the load itself is measured")
    done = threading.Event()
    failures: list[Exception] = []

    def watch() -> None:
        while not done.wait(1.0):
            try:
                samples.append(sample())
            except Exception as error:  # A gap in sampling must fail the check, not hide in a thread.
                failures.append(error)
                return

    watcher = threading.Thread(target=watch)
    watcher.start()
    try:
        with FakeTicketHttpServer(source=FakeTicketSource(), host="127.0.0.1", port=0) as tickets:
            metrics = score_arm(
                episodes, backend=backend, modality="a11y_tree", ticket_base_url=tickets.base_url
            ).__dict__
    finally:
        done.set()
        watcher.join()
    samples.append(sample())
    if failures:
        raise RuntimeError("memory sampling stopped during the run") from failures[0]

    report = verdict(
        samples=samples,
        tag=args.tag,
        limit_mb=limit_mb,
        quantization=str(details.get("quantization_level", "")),
        metrics=metrics,
    )
    report |= {"tag": args.tag, "model_details": details, "arm": metrics, "samples": samples}
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"fit-check: {'PASS' if report['pass'] else 'NOT PASSED'}")
    return 0 if report["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())
