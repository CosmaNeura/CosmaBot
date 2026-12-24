"""Print the layout, key names and value types of 3 capture episodes. Never a value.

For docs/cosmabot/m5-gate-runbook.md. Files and keys can carry data too, so any path part or
key that is not a plain word is replaced. So is a key seen for fewer than 3 patients, because a
real field name repeats and a name or drug used as a key mostly does not. An episode is described only when its patient number
can be read and is not locked (OpenEMR pids 2, 7 and 10).

  uv run python scripts/cosmabot/m5-dataset-shape.py DATASET --out dataset-shape.json
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from cosmas_os.eval_harness.subject_fences import LOCKED_SUBJECT_NUMBERS_BY_APP

LOCKED = LOCKED_SUBJECT_NUMBERS_BY_APP["openemr"]
PID_KEY = re.compile(r"^(?:set_?)?(?:pid|patient_?(?:id|pid|number)|subject_?id)$", re.IGNORECASE)
PID_TEXT = re.compile(r"(?:pid|patient_?id|subject_?id)[\"']?\s*(?:=|:|%3D|-|_)\s*[\"']?0*(\d+)", re.IGNORECASE)
# Folder and file words that may be shown. Everything else in a path is hidden.
PATH_WORDS = frozenset(
    "a11y accessibility action actions axtree blind capture captures data dataset datasets dom emr episode "
    "episodes event events frame frames html image images index info json log logs manifest meta metadata "
    "network openemr page pages qc raw readme recording recordings report reports run runs schema screen "
    "screens screenshot screenshots session sessions snapshot snapshots split splits state states step steps "
    "summary task tasks test trace traces train tree trees val video videos workflow workflows".split()
)


def safe_path(path: Path) -> str:
    def part(text: str) -> str:
        return "".join(
            token if not token.isalnum() or token.lower() in PATH_WORDS else ("<n>" if token.isdigit() else "<w>")
            for token in re.findall(r"[^\W_]+|[\W_]", text)
        )

    suffix = path.suffix if re.fullmatch(r"\.[a-z0-9]{1,5}", path.suffix) else ""
    pieces = list(path.parts)
    pieces[-1] = pieces[-1][: len(pieces[-1]) - len(suffix)] if suffix else pieces[-1]
    return "/".join(part(piece) for piece in pieces) + suffix


def key_names(value: Any) -> set[str]:
    """Every plain-word key at any depth."""
    if isinstance(value, dict):
        own = {key for key in value if re.fullmatch(r"[a-z_][A-Za-z_]{0,40}\d?", key)}
        return own.union(*(key_names(item) for item in value.values()))
    if isinstance(value, list):
        return set().union(*(key_names(item) for item in value))
    return set()


def shape(value: Any, shown: set[str]) -> Any:
    """Key names and types only. List items are merged into one shape."""
    if isinstance(value, dict):
        merged: dict[str, list[Any]] = {}
        for key, item in value.items():
            merged.setdefault(key if key in shown else "<key>", []).append(item)
        return {key: merge([shape(item, shown) for item in items]) for key, items in sorted(merged.items())}
    if isinstance(value, list):
        return [merge([shape(item, shown) for item in value])] if value else []
    return "null" if value is None else type(value).__name__


def merge(shapes: list[Any]) -> Any:
    """One shape for several values: dict keys are joined, and differing types are listed."""
    dicts = [item for item in shapes if isinstance(item, dict)]
    lists = [item for item in shapes if isinstance(item, list)]
    names = {name for item in shapes if isinstance(item, str) for name in item.split(" | ")}
    kinds: list[Any] = []
    if dicts:
        # "key?" marks a key that some of the merged objects do not have.
        joined: dict[str, Any] = {}
        for key in sorted({key.rstrip("?") for item in dicts for key in item}):
            present = [item[name] for item in dicts for name in (key, f"{key}?") if name in item]
            joined[key if all(key in item for item in dicts) else f"{key}?"] = merge(present)
        kinds.append(joined)
    if lists:
        inner = [entry for item in lists for entry in item]
        kinds.append([merge(inner)] if inner else [])
    if names:
        kinds.append(" | ".join(sorted(names)))
    return kinds[0] if len(kinds) == 1 else {"<one of>": kinds}


def patient_numbers(value: Any) -> set[int]:
    if isinstance(value, dict):
        found = {
            int(str(item))
            for key, item in value.items()
            if PID_KEY.match(key) and not isinstance(item, bool) and re.fullmatch(r"\d{1,9}", str(item))
        }
        return found.union(*(patient_numbers(item) for item in value.values())) if value else found
    if isinstance(value, list):
        return set().union(*(patient_numbers(item) for item in value))
    if isinstance(value, str):
        return {int(number) for number in PID_TEXT.findall(value)}
    return set()


def episodes(root: Path) -> Iterator[dict[str, Any]]:
    """Each episode as {hidden-safe file name: parsed JSON}."""
    for listing in sorted(root.rglob("episodes*.jsonl")):
        for line in listing.read_text(encoding="utf-8").splitlines():
            if line.strip():
                yield {safe_path(listing.relative_to(root)): json.loads(line)}
        return
    for listing in sorted(root.rglob("episodes*.json")):
        loaded = json.loads(listing.read_text(encoding="utf-8"))
        items = loaded.get("episodes") if isinstance(loaded, dict) else loaded
        for item in items if isinstance(items, list) else []:
            yield {safe_path(listing.relative_to(root)): item}
        return
    for folder in sorted(path for path in root.rglob("episodes") if path.is_dir()):
        for entry in sorted(folder.iterdir()):
            files = [entry] if entry.is_file() else sorted(entry.rglob("*.json*"))
            parts: dict[str, Any] = {}
            for file in files:
                name = safe_path(file.relative_to(folder))
                text = file.read_text(encoding="utf-8") if file.suffix in {".json", ".jsonl"} else ""
                if file.suffix == ".json":
                    parts[name] = json.loads(text)
                elif file.suffix == ".jsonl":
                    parts[name] = [json.loads(line) for line in text.splitlines() if line.strip()]
            if parts:
                # The folder name can be the only place the patient number is written.
                yield {**parts, "": entry.name}
        return


def describe(root: Path) -> dict[str, Any]:
    layout = Counter(safe_path(path.relative_to(root)) for path in sorted(root.rglob("*")) if path.is_file())
    chosen: list[dict[str, Any]] = []
    patients_by_key: dict[str, set[frozenset[int]]] = {}
    skipped: Counter[str] = Counter()
    total = 0
    for episode in episodes(root):
        total += 1
        numbers = patient_numbers(episode)
        if not numbers:
            skipped["patient_number_not_found"] += 1
        elif numbers & LOCKED:
            skipped["locked_patient"] += 1
        else:
            for key in key_names(list(episode.values())):
                patients_by_key.setdefault(key, set()).add(frozenset(numbers))
            if len(chosen) < 3:
                chosen.append(episode)
    shown = {key for key, patients in patients_by_key.items() if len(patients) >= 3}
    return {
        "files": dict(layout.most_common(200)),
        "file_total": layout.total(),
        "episodes_found": total,
        "episodes_skipped": dict(skipped),
        "episode_shapes": [
            {name: shape(body, shown) for name, body in episode.items() if name} for episode in chosen
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dataset", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    if not args.dataset.is_dir():
        parser.error("dataset folder not found")
    report = describe(args.dataset)
    args.out.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(f"dataset-shape: {len(report['episode_shapes'])} of 3 episodes described")
    return 0 if len(report["episode_shapes"]) == 3 else 1


if __name__ == "__main__":
    sys.exit(main())
