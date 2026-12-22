#!/bin/bash
# Copy the M5 run's result files into RUN_FOLDER/results and write manifest.json (sha256).
# Usage: m5-collect-results.sh RUN_FOLDER [EXTRA_FILE...]
# Only files that really sit inside RUN_FOLDER are taken, and never from RUN_FOLDER/raw,
# which holds packet captures and browser logs and stays on the Mac. Works on macOS bash 3.2.
set -euo pipefail

EXPECTED="preflight.txt fit-check.json gpu-limit.txt raw-custody.txt joint-egress.json egress-chrome-control.json
egress-processes.json speech.txt dataset-shape.json e1-harness.json notes.md"

refuse() { echo "refused: $1" >&2; exit 1; }

[ $# -ge 1 ] || { echo "usage: $0 RUN_FOLDER [EXTRA_FILE...]" >&2; exit 2; }
[ -d "$1" ] || refuse "run folder not found"
run=$(cd "$1" && pwd -P)
shift
results="$run/results"
[ ! -e "$results" ] && [ ! -L "$results" ] || refuse "$results already exists; move it away first"

# Print the path relative to the run folder, or refuse.
inside() {
  local file="$1" folder
  [ -f "$file" ] || refuse "not a file: $file"
  [ ! -L "$file" ] || refuse "symbolic link: $file"
  folder=$(cd "$(dirname "$file")" && pwd -P)
  file="$folder/$(basename "$file")"
  # A hard link could be a second name for a file elsewhere.
  [ -z "$(find "$file" -links +1)" ] || refuse "hard link: $file"
  # Mac disks ignore letter case, so RAW/ is raw/.
  case "$(printf '%s' "${file#"$run"/}" | tr '[:upper:]' '[:lower:]')" in
    raw/*) refuse "raw captures stay on the Mac: $file" ;;
  esac
  case "$file" in
    "$run"/*) printf '%s\n' "${file#"$run"/}" ;;
    *) refuse "outside the run folder: $file" ;;
  esac
}

# Check everything before copying anything.
names=()
missing=()
for name in $EXPECTED; do
  if [ -e "$run/$name" ] || [ -L "$run/$name" ]; then
    name=$(inside "$run/$name")
    names+=("$name")
  else
    missing+=("$name")
  fi
done
for extra in "$@"; do
  name=$(inside "$extra")
  names+=("$name")
done
[ "${#names[@]}" -gt 0 ] || refuse "no results found in $run"

mkdir "$results"
for name in "${names[@]}"; do
  mkdir -p "$results/$(dirname "$name")"
  cp "$run/$name" "$results/$name"
done

python3 - "$results" ${missing[@]+"${missing[@]}"} <<'PY'
import hashlib, json, pathlib, sys
root = pathlib.Path(sys.argv[1])
files = [p for p in sorted(root.rglob("*")) if p.is_file()]
manifest = {
    "schema_version": 1,
    "files": [{"path": p.relative_to(root).as_posix(), "bytes": p.stat().st_size,
               "sha256": hashlib.sha256(p.read_bytes()).hexdigest()} for p in files],
    "missing": sys.argv[2:],
}
(root / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
PY
# Without this, Mac tar adds ._ files that the manifest does not list.
COPYFILE_DISABLE=1 tar -czf "$run/m5-results.tgz" -C "$run" results
echo "$run/m5-results.tgz"
for name in ${missing[@]+"${missing[@]}"}; do echo "missing: $name"; done
