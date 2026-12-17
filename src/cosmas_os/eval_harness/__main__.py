"""CLI entry point for the Week 1 OpenEMR + App #2 eval harness & speech baseline.

Examples:
  # Run 4-arm synthetic matrix (or pass --dataset /workspace/emr-openemr on eval box):
  uv run python -m cosmas_os.eval_harness run-eval

  # Run against live loopback Ollama on John's M5 Mac:
  uv run python -m cosmas_os.eval_harness run-eval --dataset /workspace/emr-openemr \\
      --provider ollama --base-url http://127.0.0.1:11434 \\
      --medgemma-tag medgemma2:e4b --gemma4-tag gemma4:e4b

  # Stand up the licence-checked unseen second synthetic clinical app on loopback:
  uv run python -m cosmas_os.eval_harness serve-second-app --port 8765

  # Score PriMock57 speech baseline bundle (Whisper turbo, Parakeet v2, Scribe cloud):
  uv run python -m cosmas_os.eval_harness run-speech
"""

from __future__ import annotations

import argparse
import json
import signal
import sys
import time
from pathlib import Path

from .arms import LoopbackHttpModelBackend, ModelArmBackend
from .contracts import MODALITIES
from .runner import default_synthetic_fixture_path, run_four_arm_eval_matrix
from .screenshots import ScreenshotStore
from .second_app import SecondAppHttpServer
from .speech_baseline import run_speech_baseline_bundle


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m cosmas_os.eval_harness")
    sub = parser.add_subparsers(dest="command", required=True)

    eval_p = sub.add_parser("run-eval", help="Run the 4-arm OpenEMR + unseen App #2 eval matrix")
    eval_p.add_argument("--dataset", type=Path, default=None, help="Path to /workspace/emr-openemr or JSON/JSONL")
    eval_p.add_argument(
        "--provider",
        choices=("synthetic", "ollama", "mlx"),
        default="synthetic",
        help="Model execution backend (default: deterministic synthetic)",
    )
    eval_p.add_argument("--base-url", type=str, default="http://127.0.0.1:11434", help="Loopback Ollama/MLX URL")
    eval_p.add_argument("--medgemma-tag", type=str, default="medgemma2:e4b", help="Local tag for MedGemma 2 E4B")
    eval_p.add_argument("--gemma4-tag", type=str, default="gemma4:e4b", help="Local tag for Gemma 4 E4B")
    eval_p.add_argument(
        "--screenshots-root",
        type=Path,
        default=None,
        help="Folder that screenshot_ref paths are relative to (default: the dataset's folder)",
    )
    eval_p.add_argument("--tree-only", action="store_true", help="Skip the two screenshot arms")
    eval_p.add_argument("--timeout-seconds", type=float, default=120.0, help="Limit for each live model call")

    app_p = sub.add_parser("serve-second-app", help="Serve the synthetic Medplum-shaped second test app on loopback")
    app_p.add_argument("--host", type=str, default="127.0.0.1", help="Loopback bind host (127.0.0.1 or localhost)")
    app_p.add_argument("--port", type=int, default=8765, help="Loopback bind port (default: 8765)")

    speech_p = sub.add_parser("run-speech", help="Score PriMock57 speech baseline bundle")
    speech_p.add_argument("--bundle", type=Path, default=None, help="Path to PriMock57 predictions JSON bundle")

    args = parser.parse_args(argv)

    if args.command == "run-eval":
        backends: dict[str, ModelArmBackend] | None = None
        if args.provider != "synthetic":
            dataset = args.dataset or default_synthetic_fixture_path()
            screenshots = ScreenshotStore(
                args.screenshots_root or (dataset if dataset.is_dir() else dataset.parent)
            )
            live_backends: dict[str, ModelArmBackend] = {
                "medgemma-2-e4b": LoopbackHttpModelBackend(
                    model_seat="medgemma-2-e4b",
                    provider=args.provider,
                    model_tag=args.medgemma_tag,
                    base_url=args.base_url,
                    timeout_seconds=args.timeout_seconds,
                    screenshots=screenshots,
                ),
                "gemma-4-e4b": LoopbackHttpModelBackend(
                    model_seat="gemma-4-e4b",
                    provider=args.provider,
                    model_tag=args.gemma4_tag,
                    base_url=args.base_url,
                    timeout_seconds=args.timeout_seconds,
                    screenshots=screenshots,
                ),
            }
            backends = live_backends
        report = run_four_arm_eval_matrix(
            dataset_path=args.dataset,
            backends_by_seat=backends,
            modalities=("a11y_tree",) if args.tree_only else MODALITIES,
        )
        print(json.dumps(report, indent=2, sort_keys=True))
        return 0

    if args.command == "run-speech":
        report = run_speech_baseline_bundle(fixture_path=args.bundle)
        print(json.dumps(report, indent=2, sort_keys=True))
        return 0

    if args.command == "serve-second-app":
        stop_flag = False

        def _handle_sig(_signum: int, _frame: object) -> None:
            nonlocal stop_flag
            stop_flag = True

        signal.signal(signal.SIGINT, _handle_sig)
        signal.signal(signal.SIGTERM, _handle_sig)
        with SecondAppHttpServer(host=args.host, port=args.port) as srv:
            print(
                json.dumps(
                    {
                        "ok": True,
                        "app_id": "medplum_synth",
                        "base_url": srv.base_url,
                        "sample_routes": [
                            f"{srv.base_url}/app2/subjects/mp-401/encounter-note",
                            f"{srv.base_url}/app2/subjects/mp-401/portal-thread",
                            f"{srv.base_url}/app2/subjects/mp-402/diagnostic-order",
                            f"{srv.base_url}/app2/subjects/mp-402/medication-proposal",
                        ],
                    }
                ),
                flush=True,
            )
            while not stop_flag:
                time.sleep(0.25)
        return 0

    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
