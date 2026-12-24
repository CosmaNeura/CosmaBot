"""Linux tests for the helpers behind docs/cosmabot/m5-gate-runbook.md. Invented data only."""

from __future__ import annotations

import base64
import hashlib
import importlib.util
import json
import os
import signal
import subprocess
import sys
import tarfile
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest

SCRIPTS = Path(__file__).resolve().parents[2] / "scripts" / "cosmabot"
COLLECT = SCRIPTS / "m5-collect-results.sh"


def load(name: str) -> ModuleType:
    spec = importlib.util.spec_from_file_location(name.replace("-", "_"), SCRIPTS / f"{name}.py")
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def collect(run: Path, *extra: Path | str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["bash", str(COLLECT), str(run), *map(str, extra)], capture_output=True, text=True, check=False
    )


@pytest.fixture
def run_folder(tmp_path: Path) -> Path:
    run = tmp_path / "run"
    (run / "raw").mkdir(parents=True)
    (run / "raw" / "egress.pcapng").write_bytes(b"packets")
    (run / "fit-check.json").write_text('{"pass": true}\n')
    (run / "notes.md").write_text("invented\n")
    return run


# --- collect script -------------------------------------------------------------------------


def test_collect_hashes_every_file_and_lists_what_is_missing(run_folder: Path) -> None:
    (run_folder / "more").mkdir()
    (run_folder / "more" / "extra.txt").write_text("extra")
    done = collect(run_folder, run_folder / "more" / "extra.txt")
    assert done.returncode == 0, done.stderr
    results = run_folder / "results"
    manifest = json.loads((results / "manifest.json").read_text())
    expected = {"fit-check.json", "notes.md", "more/extra.txt"}
    assert {entry["path"] for entry in manifest["files"]} == expected
    for entry in manifest["files"]:
        body = (run_folder / entry["path"]).read_bytes()
        assert (entry["sha256"], entry["bytes"]) == (hashlib.sha256(body).hexdigest(), len(body))
    assert "joint-egress.json" in manifest["missing"] and "fit-check.json" not in manifest["missing"]
    assert "missing: joint-egress.json" in done.stdout
    with tarfile.open(run_folder / "m5-results.tgz") as archive:
        packed = {member.name for member in archive.getmembers() if member.isfile()}
    assert packed == {f"results/{name}" for name in expected | {"manifest.json"}}


@pytest.mark.parametrize("kind", ["absolute", "dotdot", "file_link", "folder_link", "sibling_prefix", "raw", "raw_upper", "hard_link", "gone"])
def test_collect_refuses_files_outside_the_run_folder(run_folder: Path, tmp_path: Path, kind: str) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.txt").write_text("outside")
    (outside / "linked.txt").write_text("outside")
    sibling = tmp_path / "run-other"
    sibling.mkdir()
    (sibling / "secret.txt").write_text("outside")
    (run_folder / "link.txt").symlink_to(outside / "secret.txt")
    (run_folder / "folder").symlink_to(outside)
    (run_folder / "RAW").mkdir(exist_ok=True)
    (run_folder / "RAW" / "egress.txt").write_text("packets")
    (run_folder / "hard.txt").hardlink_to(outside / "linked.txt")
    paths = {
        "raw_upper": run_folder / "RAW" / "egress.txt",
        "hard_link": run_folder / "hard.txt",
        "absolute": outside / "secret.txt",
        "dotdot": f"{run_folder}/../outside/secret.txt",
        "file_link": run_folder / "link.txt",
        "folder_link": run_folder / "folder" / "secret.txt",
        "sibling_prefix": sibling / "secret.txt",
        "raw": run_folder / "raw" / "egress.pcapng",
        "gone": run_folder / "nothing.txt",
    }
    done = collect(run_folder, paths[kind])
    assert done.returncode == 1
    assert "refused" in done.stderr
    # Refused before anything was copied.
    assert not (run_folder / "results").exists() and not (run_folder / "m5-results.tgz").exists()


def test_collect_refuses_a_linked_expected_file_an_old_result_and_an_empty_run(run_folder: Path, tmp_path: Path) -> None:
    outside = tmp_path / "outside.json"
    outside.write_text("{}")
    (run_folder / "e1-harness.json").symlink_to(outside)
    assert "symbolic link" in collect(run_folder).stderr
    (run_folder / "e1-harness.json").unlink()
    assert collect(run_folder).returncode == 0
    assert "already exists" in collect(run_folder).stderr
    empty = tmp_path / "empty"
    empty.mkdir()
    assert "no results found" in collect(empty).stderr


# --- fit check ------------------------------------------------------------------------------


def fit_inputs(**changes: Any) -> dict[str, Any]:
    size = changes.pop("size", 7.5e9)
    swaps = changes.pop("swaps", [100.0, 90.0, 100.0])
    names = changes.pop("names", ["e4b:q4"])
    median = changes.pop("median", 3000.0)
    samples = [{"swap_mib": swap, "loaded": [{"name": name, "size": size} for name in names]} for swap in swaps]
    metrics = {"replies_total": changes.pop("replies", 16), "bad_reply_rate": 0.5, "latency_p50_ms": median}
    return {
        "samples": samples, "tag": "e4b:q4", "limit_mb": 10_700, "quantization": "Q4_K_M", "metrics": metrics,
    } | changes


def test_fit_passes_exactly_at_the_limits() -> None:
    assert load("m5-fit-check").verdict(**fit_inputs())["pass"] is True


@pytest.mark.parametrize(
    ("changes", "failed"),
    [
        ({"size": 7.51e9}, {"peak_at_most_7_5_gb"}),
        ({"swaps": [100.0, 100.1, 100.0]}, {"swap_did_not_grow"}),
        ({"swaps": [100.0]}, {"swap_did_not_grow"}),
        ({"median": 3000.1}, {"median_at_most_3_s"}),
        ({"replies": 0}, {"median_at_most_3_s"}),
        ({"limit_mb": 0}, {"gpu_limit_was_set"}),
        ({"quantization": "F16"}, {"model_is_4_bit"}),
        ({"names": ["e4b:q4", "other:1"]}, {"only_this_model_was_loaded"}),
        ({"names": []}, {"model_size_was_seen", "peak_at_most_7_5_gb"}),
    ],
)
def test_fit_fails_on_each_broken_or_unmeasured_line(changes: dict[str, Any], failed: set[str]) -> None:
    report = load("m5-fit-check").verdict(**fit_inputs(**changes))
    assert report["pass"] is False
    assert {name for name, ok in report["checks"].items() if not ok} == failed


def test_swap_units() -> None:
    parse = load("m5-fit-check").parse_swap_used_mib
    assert parse("total = 4096.00M  used = 3105.50M  free = 990.50M  (encrypted)") == 3105.5
    assert parse("total = 4.00G  used = 1.50G  free = 2.50G") == 1536.0
    with pytest.raises(ValueError):
        parse("unreadable")


@pytest.fixture
def fake_ollama() -> Iterator[tuple[str, dict[str, Any]]]:
    """A loopback stand-in that loads its model on the first question."""
    state: dict[str, Any] = {"loaded": False, "asked": 0}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            del format, args

        def reply(self, body: Any) -> None:
            data = json.dumps(body).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self) -> None:
            self.reply({"models": [{"name": "e4b:q4", "size": 5_000_000_000}] if state["loaded"] else []})

        def do_POST(self) -> None:
            self.rfile.read(int(self.headers["Content-Length"]))
            if self.path == "/api/show":
                self.reply({"details": {"quantization_level": "Q4_K_M"}})
                return
            state["loaded"] = True
            state["asked"] += 1
            self.reply({"response": "not json"})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{server.server_port}", state
    server.shutdown()
    server.server_close()


def test_fit_check_runs_the_medgemma_arm_and_refuses_a_warm_model(
    fake_ollama: tuple[str, dict[str, Any]], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    url, state = fake_ollama
    module = load("m5-fit-check")
    values = {"iogpu.wired_limit_mb": "10700", "vm.swapusage": "total = 1.00G  used = 10.00M  free = 1.00G"}
    monkeypatch.setattr(module, "sysctl", values.__getitem__)
    out = tmp_path / "fit-check.json"
    argv = ["fit", "--tag", "e4b:q4", "--base-url", url, "--out", str(out)]
    monkeypatch.setattr("sys.argv", argv)
    assert module.main() == 0
    report = json.loads(out.read_text())
    assert report["arm"]["arm_id"] == "medgemma-2-e4b__a11y_tree"
    assert state["asked"] == report["arm"]["replies_total"] > 0
    assert (report["peak_model_gb"], report["bad_reply_rate"]) == (5.0, 1.0)
    # The model is now loaded, so a second run could not see the load.
    with pytest.raises(SystemExit):
        module.main()


# --- dataset shape --------------------------------------------------------------------------


def test_shape_prints_no_value_and_skips_locked_or_unknown_patients(tmp_path: Path) -> None:
    module = load("m5-dataset-shape")
    folder = tmp_path / "dataset"
    folder.mkdir()
    rows: list[dict[str, Any]] = [
        {"meta": {"pid": pid}, "locked_only_key": True} for pid in (2, "7", "010")
    ]
    rows.append({"url": "/interface/patient.php?set_pid=10", "locked_only_key": True})
    rows.append({"unknown_only_key": "Invented Person"})
    rows += [
        {"meta": {"pid": 4}, "steps": [{"name": "Zed"}, {"name": None, "x": 1.5}], "Zed Canary": 1, "zedcanaryol": 1},
        {"meta": {"pid": 5}, "steps": [{"name": "a", "x": 1.5}]},
        {"meta": {"pid": 6}, "steps": [{"name": "a", "x": 1.5}], "note": "Zed Canary"},
        {"meta": {"pid": 8}, "fourth_only_key": 1},
        # A value used as a key: seen for two patients only, however often.
        *({"meta": {"pid": pid}, "steps": [], "zedcanaryol": 1} for pid in (4, 6, 6)),
    ]
    (folder / "episodes.jsonl").write_text("\n".join(json.dumps(row) for row in rows))
    (tmp_path / "shots").mkdir()
    (tmp_path / "shots" / "zed-canary-pid-44.png").write_bytes(b"x")
    report = module.describe(tmp_path)
    text = json.dumps(report)
    for hidden in ("Zed", "zed", "canary", "44", "Invented", "locked_only_key", "unknown_only_key", "fourth_only_key"):
        assert hidden not in text
    assert report["episodes_found"] == 12
    assert report["episodes_skipped"] == {"locked_patient": 4, "patient_number_not_found": 1}
    assert report["files"] == {"dataset/episodes.jsonl": 1, "<w>/<w>-<w>-<w>-<n>.png": 1}
    assert len(report["episode_shapes"]) == 3
    assert report["episode_shapes"][0] == {
        "dataset/episodes.jsonl": {"<key>": "int", "meta": {"pid": "int"}, "steps": [{"name": "null | str", "x?": "float"}]}
    }


def test_shape_reads_the_patient_number_from_an_episode_folder_name(tmp_path: Path) -> None:
    module = load("m5-dataset-shape")
    for name in ("run_pid-10_lab", "run_pid-11_lab", "run_pid-12_lab", "run_pid-13_lab"):
        folder = tmp_path / "episodes" / name
        folder.mkdir(parents=True)
        (folder / "trace.json").write_text(json.dumps({"kind": "click"}))
    report = module.describe(tmp_path)
    assert report["episodes_skipped"] == {"locked_patient": 1}
    assert report["episode_shapes"] == [{"run_<w>-<n>_<w>/trace.json": {"kind": "str"}}] * 3


# --- egress readers -------------------------------------------------------------------------


def node(expression: str, value: Any) -> Any:
    module = (SCRIPTS / "m5-joint-egress.mjs").as_uri()
    code = (
        f"import * as m from {json.dumps(module)}; import {{readFileSync}} from 'node:fs';"
        f"const v = JSON.parse(readFileSync(0, 'utf8')); console.log(JSON.stringify({expression}));"
    )
    done = subprocess.run(
        ["node", "--input-type=module", "-e", code], input=json.dumps(value), capture_output=True, text=True, check=True
    )
    return json.loads(done.stdout)


EXTENSION = "chrome-extension://synthetic"
PAGE = "http://127.0.0.1:8765"
TYPED = "ZZM5WHILERECORDING7302"


def netlog(
    *extra: dict[str, Any], body: str = "ZZM5CONTROLBODY7309", url: str = "ZZM5CONTROLURL7308"
) -> dict[str, Any]:
    sent = base64.b64encode(body.encode()).decode()
    return {
        "constants": {"logEventTypes": {"REQUEST": 1, "SOCKET_BYTES_SENT": 2}},
        "events": [
            {"type": 1, "params": {"url": f"http://127.0.0.1:8765/?control={url}", "initiator": PAGE}},
            {"type": 2, "params": {"byte_count": len(body), "bytes": sent}},
            {"type": 1, "params": {"url": "https://browser-vendor.example/ping", "initiator": "not an origin"}},
            *extra,
        ],
    }


def read_netlog(log: dict[str, Any]) -> dict[str, Any]:
    return node(f"m.readNetLog(v, {json.dumps(EXTENSION)})", log)


def test_netlog_passes_clean_traffic_and_names_outside_hosts() -> None:
    report = read_netlog(netlog())
    assert report["pass"] is True
    assert report["external_hosts"] == {"browser-vendor.example": 1}


@pytest.mark.parametrize("shift", ["", "a", "ab"])
@pytest.mark.parametrize("form", ["plain", "base64", "utf16"])
def test_netlog_finds_a_typed_marker_in_sent_bytes(shift: str, form: str) -> None:
    text = f"{shift}{TYPED} tail"
    body = {
        "plain": text.encode(),
        "base64": base64.b64encode(text.encode()),
        "utf16": text.encode("utf-16-le"),
    }[form]
    event = {"type": 2, "params": {"byte_count": len(body), "bytes": base64.b64encode(body).decode()}}
    report = read_netlog(netlog(event))
    assert report["pass"] is False
    assert report["marker_hits"] == {"typed_recording": ["SOCKET_BYTES_SENT"]}


def test_netlog_fails_on_a_marker_in_a_url_an_extension_request_or_a_missing_control() -> None:
    in_url = {"type": 1, "params": {"url": f"https://elsewhere.example/?q={TYPED}"}}
    assert read_netlog(netlog(in_url))["pass"] is False
    # A content script's request carries the page's origin; a WebSocket hides what it sends.
    for scheme, origin in (("https", EXTENSION), ("https", PAGE), ("wss", PAGE)):
        request = {"type": 1, "params": {"url": f"{scheme}://elsewhere.example/", "initiator": origin}}
        report = read_netlog(netlog(request))
        assert (report["pass"], report["unexpected_requests_by_page_or_extension"]) == (False, ["elsewhere.example"])
    # The log was not taken with sent bytes, so silence proves nothing.
    assert read_netlog(netlog(body="other"))["pass"] is False
    assert read_netlog(netlog(url="other"))["pass"] is False


CLERK = "invented.clerk.accounts.dev"


def clerk_log(*extra: dict[str, Any], origin: str = EXTENSION) -> dict[str, Any]:
    """A sign-in, a token fetch, a socket to Clerk and a socket to another host."""
    log = netlog()
    log["constants"]["logEventTypes"] |= {
        "URL_REQUEST_START_JOB": 3, "SOCKET_POOL_CONNECT_JOB_CREATED": 4, "SOCKET_ALIVE": 5,
        "SOCKET_BYTES_RECEIVED": 6, "SSL_SOCKET_BYTES_SENT": 7,
    }
    for path in ("sign_ins", "sessions/sess_secret/tokens"):
        url = f"https://{CLERK}/v1/client/{path}?jwt=secret"
        # Chrome logs one request under several event types; only one of them counts it.
        log["events"] += [
            {"type": kind, "params": {"url": url, "method": "POST", "initiator": origin}} for kind in (1, 3)
        ]
    for job, host in ((10, CLERK), (20, "browser-vendor.example")):
        group = {"group_id": f"pm/https://{host} <https://{host} same_site>"}
        log["events"] += [
            {"type": 4, "source": {"id": job}, "params": group},
            {"type": 5, "source": {"id": job + 1}, "params": {"source_dependency": {"id": job}}},
            {"type": 2, "source": {"id": job + 1}, "params": {"byte_count": 300 + job}},
            {"type": 7, "source": {"id": job + 1}, "params": {"byte_count": 5}},
            {"type": 6, "source": {"id": job + 1}, "params": {"byte_count": 900 + job}},
            {"type": 6, "source": {"id": job + 1}, "params": {"byte_count": 1}},
        ]
    log["events"] += extra
    return log


def read_clerk(log: dict[str, Any], host: str | None = CLERK) -> dict[str, Any]:
    return node(f"m.readNetLog(v, {json.dumps(EXTENSION)}, {json.dumps(host)})", log)


def test_clerk_traffic_is_expected_and_reported_as_host_and_counts_only() -> None:
    report = read_clerk(clerk_log())
    assert report["pass"] is True
    assert report["clerk"] == {
        "host": CLERK, "requests": 2, "bytes_sent": 310, "bytes_received": 911,
        "sign_in_seen": True, "token_fetch_seen": True,
    }
    assert "secret" not in json.dumps(report)


def test_only_the_extension_may_call_only_its_own_clerk_host() -> None:
    assert read_clerk(clerk_log(), None)["pass"] is False  # a build without sign-in expects no Clerk at all
    assert read_netlog(clerk_log())["pass"] is False  # and that is the default
    assert read_clerk(clerk_log(origin=PAGE))["pass"] is False
    for url in (
        "https://other.clerk.accounts.dev/", "https://clerk-telemetry.com/v1/event", f"http://{CLERK}/",
        f"https://{CLERK}:8443/", f"wss://{CLERK}/",
    ):
        report = read_clerk(clerk_log({"type": 1, "params": {"url": url, "initiator": EXTENSION}}))
        assert (report["pass"], len(report["unexpected_requests_by_page_or_extension"])) == (False, 1), url
    # Expected host or not, page and typed text may not be in it.
    typed = base64.b64encode(TYPED.encode()).decode()
    assert read_clerk(clerk_log({"type": 7, "source": {"id": 11}, "params": {"bytes": typed}}))["pass"] is False


def test_clerk_reads_and_other_calls_do_not_count_as_sign_in_or_token_fetch() -> None:
    log = clerk_log()
    for event in log["events"]:
        if event["type"] == 3:
            event["params"]["method"] = "GET"
    log["events"].append(
        {"type": 3, "params": {"url": f"https://{CLERK}/v1/client", "method": "POST", "initiator": EXTENSION}}
    )
    clerk = read_clerk(log)["clerk"]
    assert (clerk["requests"], clerk["sign_in_seen"], clerk["token_fetch_seen"]) == (3, False, False)


def test_clerk_host_comes_from_the_built_extension_and_nothing_else_is_allowed() -> None:
    api = "http://127.0.0.1:8766"
    source = json.loads((SCRIPTS.parents[1] / "clients" / "extension" / "manifest.json").read_text(encoding="utf-8"))
    assert node(f"m.clerkHostOf(v, '{api}')", source) is None

    def host(*origins: str) -> Any:
        policy = f"default-src 'self'; connect-src {' '.join((api, *origins))}; base-uri 'none'"
        return node(
            f"(() => {{ try {{ return m.clerkHostOf(v, '{api}'); }} catch {{ return 'refused'; }} }})()",
            {"content_security_policy": {"extension_pages": policy}},
        )

    assert host(f"https://{CLERK}") == CLERK
    for origins in (
        ["https://elsewhere.example"], [f"http://{CLERK}"], [f"https://{CLERK}", "https://elsewhere.example"],
        ["https://clerk.accounts.dev.example"], [f"https://{CLERK}.example"],
    ):
        assert host(*origins) == "refused", origins


# Speaks just enough DevTools to be signed in to. Like Chrome, its log then holds the password.
FAKE_CHROME = """#!{python}
import json, os, sys
from pathlib import Path
from websockets.sync.server import serve
flags = dict(arg[2:].split("=", 1) for arg in sys.argv[1:] if "=" in arg)
log, profile = Path(flags["log-net-log"]), Path(flags["user-data-dir"])
log.write_text("open")
Path(os.environ["FAKE_CHROME_PID"]).write_text(str(os.getpid()))
def talk(socket):
    for text in socket:
        call = json.loads(text)
        if "__m5Submitted === true" in call["params"].get("expression", ""):
            log.write_text(json.dumps({{"typed": "INVENTED-PASSWORD"}}))
        socket.send(json.dumps({{"id": call["id"], "result": {{"result": {{"value": True}}}}}}))
        if call["method"] == "Browser.close":
            os._exit(0)
with serve(talk, "127.0.0.1", 0) as server:
    (profile / "DevToolsActivePort").write_text(f"{{server.socket.getsockname()[1]}}\\n/devtools\\n")
    server.serve_forever()
"""


@pytest.mark.parametrize("way_out", ["SIGTERM", "SIGINT", "SIGHUP", "crash", "close"])
def test_chrome_log_and_profile_are_gone_however_the_run_ends_after_sign_in(tmp_path: Path, way_out: str) -> None:
    chrome, log, temp = tmp_path / "chrome", tmp_path / "raw" / "run-netlog.json", tmp_path / "temp"
    chrome.write_text(FAKE_CHROME.format(python=sys.executable))
    chrome.chmod(0o755)
    log.parent.mkdir()
    temp.mkdir()
    endings = {"crash": "throw new Error('late failure');", "close": "await browser.close(); process.exit(0);"}
    code = f"""
        import * as m from {json.dumps((SCRIPTS / "m5-joint-egress.mjs").as_uri())};
        const browser = await m.openBrowser(
          {{chrome: {json.dumps(str(chrome))}, out: {json.dumps(str(tmp_path))}, label: 'run'}});
        await m.waitForSignIn(async expression =>
          (await browser.send('Runtime.evaluate', {{expression}})).result.value);
        console.log('signed in');
        await new Promise(go => process.stdin.once('data', go));
        {endings.get(way_out, "")}
        setInterval(() => {{}}, 1000);
    """
    pid_file = tmp_path / "chrome.pid"
    run = subprocess.Popen(
        ["node", "--input-type=module", "-e", code], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, text=True, env=os.environ | {"TMPDIR": str(temp), "FAKE_CHROME_PID": str(pid_file)},
    )
    try:
        assert run.stdout and run.stdin
        assert any(line == "signed in\n" for line in run.stdout)
        assert "INVENTED-PASSWORD" in log.read_text()  # there is something to delete
        assert list(temp.iterdir())
        if way_out.startswith("SIG"):
            run.send_signal(signal.Signals[way_out])
        else:
            run.stdin.write("go\n")
            run.stdin.flush()
        expected = {"SIGTERM": 143, "SIGINT": 130, "SIGHUP": 129, "crash": 1, "close": 0}
        assert run.wait(timeout=20) == expected[way_out]
        assert not log.exists()
        assert not list(temp.iterdir())
        chrome_pid = int(pid_file.read_text())
        for _ in range(50):  # Chrome must not live on and keep writing
            if not Path(f"/proc/{chrome_pid}/cmdline").exists() or not Path(f"/proc/{chrome_pid}/cmdline").read_bytes():
                break
            time.sleep(0.1)
        else:
            pytest.fail("Chrome outlived the run")
    finally:
        run.kill()
        run.wait()


def test_runbook_shell_removes_the_chrome_log_even_when_the_script_is_killed_outright(tmp_path: Path) -> None:
    page = (SCRIPTS.parents[1] / "docs" / "cosmabot" / "m5-gate-runbook.md").read_text(encoding="utf-8")
    block = next(part for part in page.split("```bash\n") if "m5-joint-egress.mjs run " in part).split("```")[0]
    traps = "\n".join(line for line in block.splitlines() if line.startswith("trap "))
    assert block.index("trap ") < block.index("m5-joint-egress.mjs run ")
    log = tmp_path / "raw" / "run-netlog.json"
    log.parent.mkdir()
    for ending in ("sh -c 'kill -9 $$'", "kill -TERM $$", "kill -INT $$"):
        log.write_text("INVENTED-PASSWORD")
        subprocess.run(["bash", "-c", f"RUN={tmp_path}\n{traps}\n{ending}\n:"], check=False, capture_output=True)
        assert not log.exists(), ending


CAPTURE = [
    "10:00:00.1 (lo0, proc ollama:50, svc BE, out) IP 127.0.0.1.11434 > 127.0.0.1.5000: Flags [P.], length 9",
    "10:00:00.2 (en0, proc curl:60, svc BE, out) IP 192.0.2.5.5001 > 198.51.100.7.443: Flags [S], length 0",
    "10:00:00.3 (en0, proc node:61, svc BE, out) IP 192.0.2.5.5002 > 198.51.100.8.443: Flags [S], length 0",
    "10:00:00.4 (lo0, proc node:70, svc BE, out) IP6 ::1.5003 > ::1.11434: Flags [S], length 0",
    "10:00:00.5 (en0, proc Google Chrome fo:80, svc BE, out) IP 192.0.2.5.5004 > 198.51.100.9.443: UDP, length 5",
]


def read_capture(*lines: str) -> dict[str, Any]:
    return node("m.readCapture(v, {pids: [70, 71]})", "\n".join(lines))


def test_capture_passes_when_only_unwatched_processes_leave_the_mac() -> None:
    report = read_capture(*CAPTURE)
    assert report["pass"] is True
    assert report["watched_pids_with_no_packets"] == [71]
    assert report["chrome_for_testing"][0]["external_ends"] == ["198.51.100.9"]


@pytest.mark.parametrize(
    "line",
    [
        "10:00:01 (en0, proc ollama:50, svc BE, out) IP 192.0.2.5.6000 > 198.51.100.1.443: Flags [S], length 0",
        "10:00:01 (en0, proc node:70, svc BE, out) IP6 2001:db8::5.6000 > 2001:db8::1.443: Flags [S], length 0",
        "10:00:01 (en0, proc mDNSResponder:9, eproc ollama:50, out) IP 192.0.2.5.6000 > 192.0.2.1.53: 1+ A? x. (9)",
        "10:00:01 (en0, proc watch-raw:90, svc BE, out) IP 192.0.2.5.6000 > 198.51.100.1.443: Flags [S], length 0",
        "10:00:01 (en0, proc ollama:50, svc BE, in) IP 198.51.100.1.443 > 192.0.2.5.6000: Flags [S.], length 0",
    ],
)
def test_capture_fails_when_a_watched_process_leaves_the_mac(line: str) -> None:
    assert read_capture(*CAPTURE, line)["pass"] is False


def test_capture_lists_only_the_far_side() -> None:
    inbound = "10:00:01 (en0, proc ollama:50, svc BE, in) IP 198.51.100.1.443 > 192.0.2.5.6000: Flags [S.], length 0"
    ends = {flow["name"]: flow["external_ends"] for flow in read_capture(*CAPTURE, inbound)["watched"]}
    assert ends["ollama"] == ["198.51.100.1"]


def test_capture_without_its_controls_proves_nothing() -> None:
    assert read_capture(*CAPTURE[1:])["pass"] is False  # the model service was never seen
    assert read_capture(CAPTURE[0], *CAPTURE[2:])["pass"] is False  # outside traffic was never seen
    assert read_capture("")["pass"] is False


# --- joint verdict --------------------------------------------------------------------------


def step(state: str, dom: int = 0, actions: int = 0) -> dict[str, Any]:
    return {"state": state, "dom_events": dom, "actions": actions}


def watch_inputs() -> dict[str, Any]:
    return {
        "steps": {
            "before_consent": step("needs_consent"), "recording": step("recording", 5, 2),
            "paused": step("paused"), "after_stop": step("needs_consent"),
            "before_kill": step("recording", 5, 2), "after_kill": step("paused") | {"resume_offered": False},
        },
        "dumpMarkers": ["page_text"],
        "fillStates": {"before": "disabled", "stop": "killed", "open_after": "killed"},
        "custody": {"files": 1, "bytes": 900, "mode": "600", "markers": [], "files_after_stop": 0},
    }


def test_watch_passes_with_and_without_a_mac_store() -> None:
    assert node("m.judgeWatch(v)", watch_inputs())["pass"] is True
    assert node("m.judgeWatch(v)", watch_inputs() | {"custody": None})["pass"] is True


@pytest.mark.parametrize(
    ("path", "value", "failed"),
    [
        ("steps.before_consent.dom_events", 1, "nothing_recorded_before_consent"),
        ("steps.before_consent.actions", 1, "nothing_recorded_before_consent"),
        ("steps.recording.dom_events", 0, "recorded_after_consent"),
        ("steps.recording.actions", 0, "recorded_after_consent"),
        ("steps.paused.actions", 1, "nothing_recorded_while_paused"),
        ("steps.paused.state", "recording", "nothing_recorded_while_paused"),
        ("steps.after_stop.dom_events", 1, "nothing_recorded_after_stop"),
        ("steps.before_kill.actions", 0, "recording_stopped_by_kill"),  # nothing was recording to stop
        ("steps.after_kill.state", "recording", "recording_stopped_by_kill"),
        ("steps.after_kill.actions", 1, "recording_stopped_by_kill"),
        ("steps.after_kill.dom_events", 1, "recording_stopped_by_kill"),
        ("steps.after_kill.resume_offered", True, "recording_stopped_by_kill"),
        ("dumpMarkers", ["page_text", "password"], "no_typed_text_in_raw_store"),
        ("fillStates.before", "killed", "fill_locked_out"),
        ("fillStates.stop", None, "fill_locked_out"),
        ("fillStates.open_after", "disabled", "fill_locked_out"),
        ("custody.files", 0, "raw_file_encrypted_and_private"),
        ("custody.files", 2, "raw_file_encrypted_and_private"),
        ("custody.bytes", 0, "raw_file_encrypted_and_private"),
        ("custody.mode", "644", "raw_file_encrypted_and_private"),
        ("custody.markers", ["page_text"], "raw_file_encrypted_and_private"),
        ("custody.files_after_stop", 1, "raw_file_gone_after_stop"),
    ],
)
def test_watch_fails_on_each_broken_step(path: str, value: Any, failed: str) -> None:
    inputs = watch_inputs()
    *parents, last = path.split(".")
    target = inputs
    for name in parents:
        target = target[name]
    target[last] = value
    report = node("m.judgeWatch(v)", inputs)
    assert report["pass"] is False
    assert [name for name, ok in report["checks"].items() if not ok] == [failed]


def run_report() -> dict[str, Any]:
    return {
        "dry_run": False, "error": None, "watch": {"pass": True, "custody": {}},
        "recipes": {"stored": 1, "marker_hits": []},
        "model": {"model_replied": True, "free_text_prompt_refused": True}, "chrome_network": {"pass": True, "clerk": None},
    }


def test_joint_run_passes_only_when_every_part_ran_and_held() -> None:
    assert node("m.judgeRun(v)", run_report()) is True
    broken: list[dict[str, Any]] = [
        {"error": "Chrome crashed"}, {"watch": None}, {"watch": {"pass": False, "custody": {}}},
        {"watch": {"pass": True, "custody": None}},  # a real run must have looked at the Mac store
        {"recipes": None}, {"recipes": {"stored": 0, "marker_hits": []}},
        {"recipes": {"stored": 1, "marker_hits": ["password"]}}, {"model": None},
        {"model": {"model_replied": False, "free_text_prompt_refused": True}},
        {"model": {"model_replied": True, "free_text_prompt_refused": False}},
        {"chrome_network": {"pass": False}}, {"chrome_network": None},
    ]
    assert node("v.map(report => m.judgeRun(report))", [run_report() | change for change in broken]) == [False] * 12
    seen = {"sign_in_seen": True, "token_fetch_seen": True, "bytes_sent": 9}
    clerks = [seen, seen | {"sign_in_seen": False}, seen | {"token_fetch_seen": False}, seen | {"bytes_sent": 0}]
    signed_in = [run_report() | {"chrome_network": {"pass": True, "clerk": clerk}} for clerk in clerks]
    assert node("v.map(report => m.judgeRun(report))", signed_in) == [True, False, False, False]
    dry = run_report() | {"dry_run": True, "watch": {"pass": True, "custody": None}}
    assert node("m.judgeRun(v)", dry) is True


def test_model_limits_are_raised_only_after_two_product_tries_and_a_memory_stop() -> None:
    ok, stopped, slow = ({"code": code} for code in (None, "rss_limit", "timeout"))
    histories = [[], [stopped], [ok, ok], [stopped, slow], [slow, stopped], [stopped, stopped, ok]]
    assert node("v.map(m.nextLimits)", histories) == ["product", "product", None, None, "raised", None]


def test_model_verdict_separates_product_limits_and_needs_the_right_refusal() -> None:
    refused = {"ok": False, "error": {"code": "bad_request"}}
    raised_only = [{"ok": False, "limits": "product"}, {"ok": True, "limits": "raised"}]
    assert node("m.judgeModel(v[0], v[1])", [raised_only, refused]) == {
        "model_replied": True, "model_replied_within_product_limits": False, "free_text_prompt_refused": True,
    }
    for answer in ({"ok": True}, {"ok": False, "error": {"code": "transport"}}):
        assert node("m.judgeModel(v[0], v[1])", [[], answer]) == {
            "model_replied": False, "model_replied_within_product_limits": False, "free_text_prompt_refused": False,
        }


# --- runbook --------------------------------------------------------------------------------


def test_runbook_pins_every_helper_script_as_it_is_now() -> None:
    page = (SCRIPTS.parents[1] / "docs" / "cosmabot" / "m5-gate-runbook.md").read_text(encoding="utf-8")
    pins = {line[66:]: line[:64] for line in page.splitlines() if line[64:].startswith("  scripts/cosmabot/m5-")}
    actual = {
        f"scripts/cosmabot/{path.name}": hashlib.sha256(path.read_bytes()).hexdigest() for path in SCRIPTS.glob("m5-*")
    }
    assert len(actual) == 4 and pins == actual


RUNBOOK = SCRIPTS.parents[1] / "docs" / "cosmabot" / "m5-gate-runbook.md"


@pytest.fixture
def pinned_run(tmp_path: Path) -> tuple[Path, dict[str, str]]:
    """The runbook's own preflight, against an invented repository where `main` moved on after the pin."""
    origin, home = tmp_path / "origin", tmp_path / "home"
    origin.mkdir()
    home.mkdir()
    env = os.environ | {"HOME": str(home), "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"}

    def git(*args: str) -> str:
        identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false"]
        return subprocess.run(["git", *identity, *args], cwd=origin, env=env, check=True, capture_output=True, text=True).stdout.strip()

    git("init", "-q", "-b", "main")
    (origin / "product.txt").write_text("reviewed")
    git("add", ".")
    git("commit", "-qm", "pinned")
    pin = git("rev-parse", "HEAD")
    (origin / "product.txt").write_text("merged later")
    (origin / "later.txt").write_text("merged later")
    (origin / "scripts" / "cosmabot").mkdir(parents=True)
    for helper in SCRIPTS.glob("m5-*"):
        (origin / "scripts" / "cosmabot" / helper.name).write_bytes(helper.read_bytes())
    git("add", ".")
    git("commit", "-qm", "later")
    page = RUNBOOK.read_text(encoding="utf-8")
    clone = page.split("```bash\n")[1].split("```")[0]
    pinned = next(line for line in clone.splitlines() if line.startswith("PINNED="))
    assert len(pinned) == len("PINNED=") + 40 and page.count(pinned.removeprefix("PINNED=")) == 2
    clone = clone.replace("https://github.com/CosmaNeura/CosmaBot.git", str(origin)).replace(pinned, f"PINNED={pin}")
    subprocess.run(["bash", "-c", clone], env=env, check=True, capture_output=True)
    return home / "cosmabot-m5-run", env


def check_code(run: Path, env: dict[str, str], first: str = ":") -> list[str]:
    done = subprocess.run(
        ["bash", "-c", f'source "{run}/env.sh"\n{first}\ncheck_code'], env=env, capture_output=True, text=True, check=False
    )
    return [line.split(": ")[1].split(" ")[0] for line in done.stdout.splitlines() if line.startswith(("tested", "helper"))]


def test_runbook_tests_the_pinned_commit_even_after_main_moved_on(pinned_run: tuple[Path, dict[str, str]]) -> None:
    run, env = pinned_run
    checkout = run / "raw" / "CosmaBot"
    assert (checkout / "product.txt").read_text() == "reviewed"
    assert not (checkout / "later.txt").exists()
    assert check_code(run, env) == ["exactly", "as"]


@pytest.mark.parametrize(
    ("change", "expected"),
    [
        ("echo x >>product.txt", ["CHANGED", "as"]),
        ("echo x >>product.txt; git add product.txt", ["CHANGED", "as"]),
        ("echo x >extra.py", ["CHANGED", "as"]),
        ("mkdir -p scripts/cosmabot; echo x >scripts/cosmabot/json.py", ["CHANGED", "as"]),
        ("git checkout -q --detach origin/main", ["CHANGED", "as"]),
        ("git() { [ \"$1\" != status ] && command git \"$@\"; }", ["CHANGED", "as"]),  # a failed look is not a clean one
        ("echo x >>scripts/cosmabot/m5-fit-check.py", ["exactly", "CHANGED"]),
        ("rm scripts/cosmabot/m5-joint-egress.mjs", ["exactly", "CHANGED"]),
    ],
)
def test_runbook_refuses_any_other_code(pinned_run: tuple[Path, dict[str, str]], change: str, expected: list[str]) -> None:
    run, env = pinned_run
    assert check_code(run, env, change) == expected


def test_runbook_checks_the_code_before_and_after_the_run() -> None:
    blocks = [part.split("```")[0] for part in RUNBOOK.read_text(encoding="utf-8").split("```bash\n")[1:]]
    checks = [i for i, block in enumerate(blocks) if "  check_code\n" in block or " check_code;" in block]
    collects = [i for i, block in enumerate(blocks) if "m5-collect-results.sh \"$RUN\"" in block]
    assert checks == [1, len(blocks) - 1] and collects == [len(blocks) - 1]
    assert blocks[-1].index("check_code") < blocks[-1].index("m5-collect-results.sh")


def test_runbook_preflight_never_touches_another_repository_when_the_clone_fails(tmp_path: Path) -> None:
    clone = RUNBOOK.read_text(encoding="utf-8").split("```bash\n")[1].split("```")[0]
    clone = clone.replace("https://github.com/CosmaNeura/CosmaBot.git", str(tmp_path / "missing"))
    tools = tmp_path / "bin"
    tools.mkdir()
    (tools / "git").write_text(f'#!/bin/sh\necho "$1" >>"{tmp_path}/git-calls"\nexit 128\n')
    (tools / "git").chmod(0o755)
    env = os.environ | {"HOME": str(tmp_path), "PATH": f"{tools}:{os.environ['PATH']}"}
    done = subprocess.run(["bash", "-c", clone], env=env, cwd=tmp_path, capture_output=True, text=True, check=False)
    assert done.returncode == 1 and "STOP: no checkout" in done.stdout
    assert (tmp_path / "git-calls").read_text() == "clone\n"
