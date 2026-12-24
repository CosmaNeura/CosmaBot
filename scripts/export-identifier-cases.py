"""Write the frontier guard's own test texts, with the kind it gives each, for the extension's parity test.

    uv run python scripts/export-identifier-cases.py <frontier guard commit> > clients/extension/test/fixtures/identifier-parity-cases.json

Reads tests/unit/test_model_team_frontier_guard.py (PR #478) for its texts and subjects and asks the Python
guard for each answer, so the JavaScript check (clients/extension/src/chart/identifiers.mjs) is held to what
Python does, not to what its tests expect. Each text is wrapped as the one string of a JSON object, as a
chart cell is. A text whose answer depends on Python's set order (its URL-decoded form gives another kind)
is left out.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path

from cosmas_os.application.magisterium_ethics.outbound_scan import VisitDenyList
from cosmas_os.application.model_team import frontier_guard as guard

ROOT = Path(__file__).resolve().parents[1]
FIELDS = {
    "names": "names", "dates_of_birth": "datesOfBirth", "mrns": "mrns", "phones": "phones", "emails": "emails",
    "addresses": "addresses", "record_ids": "recordIds", "facility_names": "facilityNames",
}


def _tests():
    path = ROOT / "tests/unit/test_model_team_frontier_guard.py"
    spec = importlib.util.spec_from_file_location("frontier_guard_tests", path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def _texts(module, only: tuple[str, ...] = ()) -> list[str]:
    """Every string a parametrized test feeds the guard, with the sentence forms the tests build from them.

    With ``only``, just the strings of the tests whose names contain one of those words.
    """
    texts: list[str] = []
    for test_name, value in vars(module).items():
        if only and not any(word in test_name for word in only):
            continue
        for mark in getattr(value, "pytestmark", []):
            if mark.name != "parametrize":
                continue
            for row in mark.args[1]:
                row = row if isinstance(row, tuple) else (row,)
                texts += [item for item in row if isinstance(item, str)]
                texts += [item["text"] for item in row if isinstance(item, dict) and "text" in item]
    if only:
        return list(dict.fromkeys(texts))
    texts += [f"Synthorin three units, {text}, daily" for text in list(texts)]
    texts += [f"pt {text} M" for text in module.DATE_FORMS]
    texts += [f"on {text} he" for text in ("Feb 3", "february 3rd", "3 Feb", "3rd of February", "february third",
                                           "February the 3rd", "Feb 13", "Feb 30 mg", "March 3", "third")]
    texts += ["x " + value + " x" for value in module.KNOWN.values()]
    texts += ["rosemary and sclerosed", "in a sleeve", "Bupropion SR and vancomycin IV", "also alone",
              "Rose", "ina", "Lee", "al", "the Lees", "roseina", "InaLee", "Synthorin three units"]
    return list(dict.fromkeys(texts))


def _subjects(module) -> dict[str, VisitDenyList]:
    subjects = {"nobody": module.NOBODY, "known": module.SUBJECT,
                "rose": VisitDenyList(names=("Rose Ina Lee Sr", "Al IV"), dates_of_birth=module.BORN),
                "compound": VisitDenyList(names=("Anne-Marie De La Cruz",), dates_of_birth=module.BORN),
                "spoken": VisitDenyList(names=module.NOBODY.names, dates_of_birth=("1948-02-03",))}
    for field, value in module.KNOWN.items():
        subjects[f"only_{field}"] = VisitDenyList(**{"names": module.NOBODY.names, "dates_of_birth": module.BORN,
                                                    field: (value,)})
    for index, known in enumerate(["1901-02-03", "02/03/1901", "02-03-1901", "February 3, 1901", "Feb 3, 1901",
                                   "February 3 1901", "3 February 1901", "3 Feb 1901", "1901-02-03T00:00:00"]):
        subjects[f"birthday_{index}"] = VisitDenyList(names=module.NOBODY.names, dates_of_birth=(known,))
    for index, dates in enumerate([(), ("",), ("unknown",), ("1948",), ("27/11/1948",), ("1948-02-03", "sometime")]):
        subjects[f"bad_dob_{index}"] = VisitDenyList(names=module.NOBODY.names, dates_of_birth=dates)
    for index, names in enumerate([(), ("",), ("X",), ("Jr",), ("Quillon Marrowby", "X"), ("7",)]):
        subjects[f"bad_name_{index}"] = VisitDenyList(names=names, dates_of_birth=module.BORN)
    return subjects


def _kind(text: str, subject: VisitDenyList) -> str | None:
    return guard.refusal(json.dumps({"cell": text}).encode(), subject, None)


def _stable_kind(text: str, subject: VisitDenyList) -> str | None | bool:
    """The guard's answer, or False when the plain and URL-decoded forms give two kinds (set order decides)."""
    whole = _kind(text, subject)
    decoded = guard.unquote(text)
    if decoded == text:
        return whole
    real = guard.unquote
    guard.unquote = lambda value: value
    try:
        kinds = {_kind(text, subject), _kind(decoded, subject)} - {None}
    finally:
        guard.unquote = real
    return whole if len(kinds) <= 1 else False


def _blob(data: bytes) -> str:
    return hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest()


def main() -> None:
    module = _tests()
    subjects = _subjects(module)
    cases = []
    every = _texts(module)
    # Other subjects only change the known-value checks: their own tests, the known-value sentences, and
    # the clean texts, which must stay clean whoever the patient is.
    targeted = list(dict.fromkeys([
        *_texts(module, ("known", "birthday", "spoken", "compound", "whole_words", "listed")),
        *(text for text in every if text.startswith(("on ", "x "))),
        *_texts(module, ("clean_clinical_text",)),
        "rosemary and sclerosed", "in a sleeve", "Bupropion SR and vancomycin IV", "also alone",
        "Rose", "ina", "Lee", "al", "the Lees", "roseina", "InaLee", "Synthorin three units",
    ]))
    for name, subject in subjects.items():
        if name in {"nobody", "known"}:
            texts = every
        elif name.startswith("bad_"):
            texts = ["Synthorin three units"]
        else:
            texts = targeted
        for text in texts:
            kind = _stable_kind(text, subject)
            if kind is not False:
                cases.append({"text": text, "subject": name, "kind": kind})
    out = {
        "about": "Generated by scripts/export-identifier-cases.py from the frontier guard's tests. Invented data only.",
        "source": {"commit": sys.argv[1] if len(sys.argv) > 1 else None,
                   "frontier_guard_blob": _blob(Path(guard.__file__).read_bytes())},
        "subjects": {name: {FIELDS[field]: list(getattr(subject, field)) for field in FIELDS}
                     for name, subject in subjects.items()},
        "cases": cases,
    }
    # One case per line, so a rule change shows as the rows it moves.
    compact = {"separators": (",", ":"), "ensure_ascii": True}
    head = {key: value for key, value in out.items() if key != "cases"}
    print(json.dumps(head, **compact)[:-1] + ',"cases":[')
    print(",\n".join(json.dumps(case, **compact) for case in cases))
    print("]}")


if __name__ == "__main__":
    main()
