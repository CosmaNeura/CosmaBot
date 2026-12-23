"""Gate E0 finding A: no identifier leaves in the frontier bytes. All people and numbers are invented."""
import json
import re
from dataclasses import fields
from pathlib import Path
from time import monotonic

import pytest

from cosmas_os.application.fill_ticket import EncounterIdentity
from cosmas_os.application.magisterium_ethics.outbound_scan import (
    VisitDenyList,
    scan_deny_list,
    scan_patterns,
)
from cosmas_os.application.model_team.frontier_guard import REFUSAL_KINDS, UNITS, refusal
from cosmas_os.log_scrub import scrub_text

ROOT = Path(__file__).resolve().parents[2]
SAMPLES = json.loads((ROOT / "clients/extension/test/fixtures/identifier-samples.json").read_text())["samples"]
BORN = ("1903-10-29",)
NOBODY = VisitDenyList(names=("Zebulon Thackwray",), dates_of_birth=BORN)
KNOWN = {
    "names": "Quillon O'Marrowby", "dates_of_birth": "1901-02-03", "mrns": "SYN-99102", "phones": "555-0142",
    "emails": "quillon@example.invalid", "addresses": "12 Invented Mews", "record_ids": "1234567",
    "facility_names": "Invented Harbor Clinic",
}
SUBJECT = VisitDenyList(**{name: (value,) for name, value in KNOWN.items()})


def payload(text="Synthorin three units", **changes):
    body = {
        "chart": {"meds": [{"drug": "Synthorin", "dose": {"amount": 3.0, "unit": "units"}}],
                  "allergies": [], "problems": [], "quoted_vitals": []},
        "draft_item": {"kind": "med", "value": "Synthorin 3 units oral daily", "cites": [1], "drug": "Synthorin",
                       "dose_text": "three", "route": "oral", "frequency": "daily"},
        "cited_lines": [{"line_id": 1, "role": "patient", "text": text}],
    }
    return json.dumps({**body, **changes}).encode()


def check(text, subject=NOBODY, encounter=None):
    kind = refusal(payload(text), subject, encounter)
    assert kind is None or kind in REFUSAL_KINDS
    return kind


@pytest.mark.parametrize("text", [
    "BP 120/80, HR 72, T 98.6 F, SpO2 98% on room air", "B12 1000 mcg and vitamin D3 daily", "HbA1c 7.2, A1c 7.4 in 2019",
    "CD4 350, HER2 negative, G6PD normal", "COVID-19 and CYP2C19", "nystatin 100,000 units/mL", "penicillin 2,400,000 units",
    "penicillin 1200000 units once", "300 mg St. John's wort", "3 months ago had a CT", "follow up in 2 weeks with Dr",
    "1 tablet by mouth the same way", "epinephrine 1:1000", "every q4-6h", "100-1000 units", "500-1000 mg every 6 hours",
    "250-1000mg", "Bupropion SR 150 mg, vancomycin IV", "heparin 5000 units", "pain 5/10, 1/2 tablet", "0.1234567 mg/kg",
    "started in March 2024", "she may take two", "born at 32 weeks", "a newborn", "do B vitamins help", "take 2 tablets and do not drive",
    "patient reports nausea", "the drug name Synthorin", "Brand name Synthorin", "MS Contin 15 mg", "insurance denied it",
    "PID treated last year", "plan: raise to 3 units", "Assessment: stable", "I am taking Synthorin", "ICD E11.9", "take 1 at 8 and 2 at 9",
    "WBC 12000", "give 15000 units", "PLT 15000", "SYN 15000 units", "MR angiogram", "drug name: Synthorin", "seen at 8.5 weeks",
    "5 mg @ bedtime", "case of flu 2 days ago", "no 2 tablets", "at rest. Compare", "in 2019, 10-20 mg", "patient BP 120/80",
    "prednisone taper 40-30-20-10", "taper 10-40-20 mg", "platelets 250000", "WBC was 12000", "visit 2", "patient 120 lbs", "patient: 45 y/o",
    "admitted to hospital 2019", "may take 2 in 2019", "2 stents in place", "in March 2024 5 mg", "case 3 of 4", "chart: 5000 units",
    "BP 120-130 systolic", "sugars 100-120", "smoked 1990-2005", "in 2018 2019 2020", "in 2019 500-1000 mg", "2019 100 tablets", "in 2019 120 lbs",
    "1800-2000 calorie diet", "875-125 mg", "titrate 100-200", "visit 120/80", "patient 120-130", "visit 2 2019", "case 2019-2020",
    "since Feb 3 10 mg", "seen Mar 3 12 units", "Mar 3, 12 tablets", "take 2, may 10 days", "March 2024", "chart 100,000 units", "100,000-200,000 units",
    "HR 100-110 bpm", "pulse 1100-1200 bpm", "BP 1100 1200 mmHg", "EF 55-60%", "WBC 1200-1500/uL", "seen March2024", "1000-2000.5 mg", "MR 2 views",
    # A range or list of readings, then another number. Held by mistake in review round 4.
    "ibuprofen 400-600 3 times daily", "BP 120-130 2 hours later", "sugars 100-120 3 times a day", "HR 100-110 2 days", "weight 180 190 200 lbs",
    "sliding scale 150-200 2 units 201-250 4 units", "sugars 100 120 130 2 units", "at the visit 130 85 2 weeks ago",
    "case 120 80 3 days", "visit 120-130 2 units", "metformin 1000-2000 2 times daily", "taper 100-75-50 2 times daily", "1000-1500 2.5 mg",
    "in 2019 140 over 90", "in 2020 150 was my weight", "in 2019-2020 5 mg", "in 2019 100 200 mg", "2019-2020 140 over 90",
    "since Feb 3 12.5 mg", "since Feb 3 10-20 mg", "3 Feb 12.5 mg", "99 percent of 2 days", "WBC 12000 120-130", "in 2019 1234-1250 units", "BP 112-121 2 hours", "in 2019 120 80", "in 2019 118 over 76", "2019-2020 138 over 76", "visit 2 98 72 2 units", "in 2019 140 90 2 units", "in 2019 112 2 units", "since Feb 3 118 76 2 hours", "case 1 2 3 4 days", "visit 100,000 200,000 units",
    "chart 12-14 2 units", "visit 2019-2020 140 over 90", "since Feb 3 400-600 daily", "since September 12 400-600 daily", "T 98.6 100-110 today", "SpO2 98 1000 today", "SYN-10-200 mg", "chart 120-130 2 hours",
])
def test_clean_clinical_text_still_goes(text):
    assert check(text) is None


@pytest.mark.parametrize("text", [
    "started 2026-10-01", "heparin 15000 daily", "CPT 99213", "look at pharmacy.com", "I'm Taking Synthorin Daily", "COVID-2019", "Patient Reports nausea", "for 2 decreased sex drive", "taper 10-20-30 mg",
    "epinephrine 1:10000", "1 in 10000", "titrate 500-1000", "metformin 500-1000 2 times daily", "on March 3 98 72 pulse", "sugars 120 130 145", "open 0800-1700", "BP 120-130 80-90 today", "NDC 12345-6789-01", "lot 12345", "Patient Has Diabetes",
    # Three or more readings before a dose look the same as a record number (owner's choice, 23 Dec 2026).
    "sugars 112 123 131 2 units", "glucose 105 110 98 120 mg/dL", "BP 112-121 105 2 hours", "in 2019 112 76", "visit 120 80 70 2 units",
])
def test_known_holds_of_clean_text_are_on_record(text):
    """Refused though harmless. The guard holds when it cannot tell."""
    assert check(text) is not None


@pytest.mark.parametrize("sample", SAMPLES, ids=lambda sample: sample["text"])
def test_shared_samples_are_refused_by_every_python_copy_of_the_rule(sample):
    text = sample["text"]
    assert check(text) == sample["kind"]
    assert (scrub_text(text) != text) is sample["log_scrub"]
    assert scan_patterns(text).blocked


def test_shared_samples_cover_every_shape_kind():
    assert {sample["kind"] for sample in SAMPLES} == REFUSAL_KINDS - {
        "subject_unknown", "unreadable", "error", "known_name", "known_id"}


@pytest.mark.parametrize(("text", "kind"), [
    ("1901/2/3", "date"), ("3.2.1901", "date"), ("2/3/01", "date"), ("02 / 03 / 1901", "date"), ("02\u201303\u20131901", "date"),
    ("1901-02-03T00:00:00", "date"), ("3rd of February 1901", "date"), ("February 3rd, 1901", "date"), ("03-Feb-01", "date"),
    ("february third nineteen oh one", "date"), ("the third of february nineteen oh one", "date"), ("february 3 '01", "date"),
    ("february twenty-first two thousand one", "date"), ("D.O.B. is unknown", "date"), ("my birthday", "date"), ("d o b", "date"),
    ("born in 1901", "date"), ("born in February", "date"), ("1901 is when I was born", "date"), ("birth date", "date"),
    ("m.r.n. is on file", "record_id"), ("patient id 7", "record_id"), ("PID 7", "record_id"), ("chart no. 12", "record_id"),
    ("SYN-99102", "record_id"), ("AB12345", "record_id"), ("ABC-1234", "record_id"), ("number 991023 here", "record_id"),
    ("9 9 1 0 2 3", "record_id"), ("nine nine one oh two", "record_id"), ("account is ZX-88121", "record_id"),
    ("555-0142", "phone"), ("+44 20 7946 0958", "phone"), ("15550142233", "phone"), ("\uff15\uff15\uff15-0142", "phone"),
    ("quillon at example dot com", "email"), ("quillon%40example.invalid", "email"), ("quillon@localhost", "email"),
    # Forms found by the merge review.
    ("ID# 99102", "record_id"), ("ID 99102", "record_id"), ("id number 99102", "record_id"), ("record number 99102", "record_id"),
    ("Med Rec No 99102", "record_id"), ("EMR 99102", "record_id"), ("hospital number 99102", "record_id"),
    ("SYN 99102", "record_id"), ("A-12345", "record_id"),
    ("quillon @ example.invalid", "email"), ("quillon at example.invalid", "email"), ("quillon at gmail.com", "email"),
    ("quillon(at)example(dot)invalid", "email"), ("q at mail.example.com", "email"),
    ("02 03 1901", "date"), ("3 2 1901", "date"), ("1901 2 3", "date"), ("02, 03, 1901", "date"), ("02/03 1901", "date"),
    ("555.0142", "phone"), ("555 0142", "phone"),
    ("Dr. MARROWBY", "name"), ("MR QUILLON", "name"), ("Ms. O'Marrowby", "name"), ("Name: quillon", "name"), ("name=quillon", "name"),
    ("Patient: 8812", "record_id"), ("ID 9910", "record_id"), ("member 9910", "record_id"), ("Chart: 9910", "record_id"), ("Record# 9910", "record_id"), ("Encounter: SY-9910", "record_id"),
    ("pt #9910", "record_id"), ("chart 99102", "record_id"), ("hospital 99102", "record_id"), ("pt no 12", "record_id"),
    ("patient's number is 12", "record_id"), ("on 99102 today", "record_id"), ("WBC 1200034", "record_id"),
    # Record numbers written in digit groups.
    ("chart 1234-5678", "record_id"), ("on 1234-567 today", "record_id"), ("visit 1234-5678", "record_id"), ("record 123-456-789", "record_id"), ("hospital 12-345-678", "record_id"),
    ("encounter 123-4567", "record_id"), ("pt 1234 5678", "record_id"), ("my number is 1234 5678", "record_id"), ("1234 5678 2 units", "record_id"), ("1234 5678 2.5 units", "record_id"),
    ("1234-5678 3 times daily", "record_id"), ("123-456-789 2 units", "record_id"), ("12-345-678 10 mg", "record_id"), ("on 1230-4561 2 units", "record_id"),
    ("chart 12-34-56 2 units", "record_id"), ("chart 1234 5678 2 units", "record_id"), ("in 2019 1234 5678", "record_id"), ("2012 4567", "record_id"), ("since Feb 3 1234 5678", "record_id"), ("SpO2 1234 5678", "record_id"), ("room 12 345-678", "record_id"), ("SYN123 4567", "record_id"), ("chart 1990-2005-77", "record_id"), ("on 1.234 567-890", "record_id"), ("AB12 345 678", "record_id"), ("since September 12 1234 5678", "record_id"),
    # Three or more groups straight before a dose; a leading year that is part of the number.
    ("chart 123 456 789 2 units", "record_id"), ("pt: 123 456 789 2 units", "record_id"), ("my number is 123 456 789 2 units", "record_id"),
    ("case 123 456 789 2 units", "record_id"), ("pt: 12 34 56 78 2 units", "record_id"), ("number is 12 345 678 2 units", "record_id"),
    ("SYN-351 673 578 10 mg", "record_id"), ("on 123 456 789 2 units", "record_id"), ("on 12 34 56 78 2 units", "record_id"), ("12 340 671 2 units", "record_id"),
    ("chart 120 340 560 2 units", "record_id"), ("pt: 120 340 560 2.5 mg", "record_id"), ("SYN-120 340 560 2-3 units", "record_id"), ("syn_120_340_560 2 units", "record_id"),
    ("chart 120.340.560 2 units", "record_id"), ("chart 12 30 50 2 units", "record_id"), ("chart 12-34-5 2 units", "record_id"), ("chart AB-120 340 560 2 units", "record_id"), ("pt: AB120 340 560 2 units", "record_id"),
    ("2015 987 654 today", "record_id"), ("on 2024 123 456 he", "record_id"), ("2015 987 654 2 units", "record_id"), ("in 2019 1230 4560", "record_id"),
    ("1234 5678, 2 units", "record_id"), ("on 12-34-56-78", "record_id"), ("01 23 45 67 89", "phone"), ("0033 01 23 45 67 89", "phone"), ("01 23.45 67.89", "phone"),
    ("glucose 105 110, 1234 5678", "record_id"), ("Feb 3 01, 10 mg", "date"),
    ("1234-5678 2-3 units", "record_id"), ("1990-2005-77", "record_id"), ("T 98.6 1234 5678", "record_id"), ("on 1234–5678", "record_id"),
    ("chart 12-34-56", "record_id"), ("chart 12 34 56", "record_id"), ("number is 77-34-56", "record_id"), ("record: 123-456", "record_id"),
    ("Patient: 123-456", "record_id"), ("chart 12-345", "record_id"), ("chart AB-123-456", "record_id"), ("account 1,234,567", "record_id"),
    ("file 1234.567", "record_id"), ("SYN-123-456", "record_id"), ("syn_77_34_56", "record_id"), ("MR# 1234", "record_id"), ("MR #1234", "record_id"),
    ("bday soon", "date"), ("B-Day: 2/3", "date"), ("D-O-B 2/3", "date"), ("D. O. B. 2/3", "date"),
    ("12 oak st", "address"), ("12 Oak Place", "address"), ("12 Oak Circle", "address"),
    ("900 12 3456", "ssn"), ("ssn is 9", "ssn"),
    ("my name is quillon", "name"), ("I am Quillon Marrowby", "name"), ("I\u2019m Quillon Marrowby", "name"), ("Dr. Marrowby", "name"), ("mrs Marrowby", "name"),
    ("12 5th Ave", "address"), ("9 marrow court", "address"),
])
def test_other_identifier_shapes_are_refused(text, kind):
    assert check(text) == kind
    assert check(f"Synthorin three units, {text}, daily") is not None


DATE_FORMS = [
    f"{first}{sep}{second}{sep}{year}"
    for sep in ("-", "/", ".", " ", ", ", " / ", "_", "|") for first, second, year in (("02", "03", "1901"), ("2", "3", "1901"), ("27", "11", "1948"))
] + [
    f"{year}{sep}{month}{sep}{day}" for sep in ("-", "/", ".", " ", "") for year, month, day in (("1901", "02", "03"), ("1948", "11", "27"))
] + [f"{a}{sep}{b}{sep}{year}" for sep in ("-", "/", ".") for a, b, year in (("2", "3", "01"), ("11", "27", "48"), ("27", "11", "48"))] + [
    form.format(d=day, m=month, y=year, sep=sep)
    for sep in ("", " ", "-", "/", ".", ", ") for month in ("Feb", "FEB", "february", "Nov", "Sept") for day, year in (("03", "1901"), ("27", "1948"))
    for form in ("{d}{sep}{m}{sep}{y}", "{m}{sep}{d}{sep}{y}", "{y}{sep}{m}{sep}{d}")
] + ["3FEB01", "3 Feb 01", "Feb. 3, 1901", "3rd Feb 1901", "Feb 3rd of 1901", "1901 february third", "born 03FEB1901", "born03 Feb 1901"] + [
    form.format(d=day, m=month, y=year, sep=sep)
    for sep in ("-", "/", ".", " ", ", ", "_") for month in ("Feb", "FEB", "february", "Nov.") for day, year in (("03", "01"), ("3", "01"), ("27", "48"), ("3rd", "48"))
    for form in ("{d}{sep}{m}{sep}{y}", "{m}{sep}{d}{sep}{y}")
] + ["FEB0301", "27NOV48", "february third 01", "Feb the 3rd of 48", "3rd of Feb 48", "3 February of 48"]


@pytest.mark.parametrize("text", DATE_FORMS)
def test_a_full_date_is_refused_however_it_is_written(text):
    for sentence in (text, f"pt {text} M", f"Synthorin three units, {text}."):
        assert check(sentence) is not None, sentence


@pytest.mark.parametrize("known", ["1901-02-03", "02/03/1901", "02-03-1901", "February 3, 1901", "Feb 3, 1901", "February 3 1901", "3 February 1901", "3 Feb 1901", "1901-02-03T00:00:00"])
def test_a_listed_birthday_is_refused_without_its_year(known):
    subject = VisitDenyList(names=NOBODY.names, dates_of_birth=(known,))
    for text in ("Feb 3", "february 3rd", "3 Feb", "3rd of February", "february third", "February the 3rd"):
        assert check(f"on {text} he", subject) == "known_id"
        assert check(f"on {text} he") is None
    for text in ("Feb 13", "Feb 30 mg", "March 3", "third"):
        assert check(f"on {text} he", subject) is None


@pytest.mark.parametrize("day", range(1, 32))
def test_every_spoken_day_of_a_listed_birthday(day):
    words = ("first second third fourth fifth sixth seventh eighth ninth tenth eleventh twelfth thirteenth fourteenth fifteenth sixteenth "
             "seventeenth eighteenth nineteenth twentieth twenty-first twenty-second twenty-third twenty-fourth twenty-fifth twenty-sixth "
             "twenty-seventh twenty-eighth twenty-ninth thirtieth thirty-first").split()
    subject = VisitDenyList(names=NOBODY.names, dates_of_birth=(f"1901-01-{day:02}",))
    assert check(f"on january {words[day - 1]}", subject) == "known_id"


@pytest.mark.parametrize("unit", ["units", "mg", "iu", "/uL", "%", "percent", "lbs", "pounds", "bpm"])
def test_long_number_passes_only_before_a_unit(unit):
    assert check(f"1200000 {unit}") is None
    assert check("1200000 daily") == "record_id"
    assert "units?" in UNITS


@pytest.mark.parametrize(("field", "text", "kind"), [
    ("names", "Quillon said so", "known_name"), ("names", "QUILLON's dose", "known_name"), ("names", "omarrowby", "known_name"),
    ("names", "O\u2019Marrowby", "known_name"), ("names", "Marrowby", "known_name"), ("names", "q-u-i-l-l-o-n", "known_name"),
    ("names", "Q u i l l o n", "known_name"), ("names", "Qui\u200bllon", "known_name"), ("names", "Quill\u00f6n", "known_name"),
    ("names", "\uff31uillon", "known_name"), ("names", "QuillonOMarrowby", "known_name"),
    ("names", "QuillonMarrowby", "known_name"), ("names", "Quillon2", "known_name"), ("names", "quillon1901", "known_name"),
    ("dates_of_birth", "19010203 units", "known_id"), ("mrns", "syn 99102", "known_id"), ("mrns", "99102", "known_id"),
    ("mrns", "9-9-1-0-2", "known_id"), ("phones", "555 0142", "known_id"), ("emails", "quillon example invalid", "known_id"),
    ("addresses", "12 invented mews", "known_id"), ("record_ids", "1,234,567 units", "known_id"),
    ("facility_names", "invented harbor clinic", "known_id"),
])
def test_every_known_value_is_refused_in_the_forms_people_say_it(field, text, kind):
    # Only this field is known, so another field cannot do the work. Without it, only a shape rule could.
    only = VisitDenyList(**{"names": NOBODY.names, "dates_of_birth": BORN, field: (KNOWN[field],)})
    assert check(text, only) == kind
    assert check(text, NOBODY) not in {"known_name", "known_id"}


def test_every_deny_list_field_is_honoured_here_and_in_the_ethics_scan():
    assert {field.name for field in fields(VisitDenyList)} == set(KNOWN)
    for name, value in KNOWN.items():
        only = VisitDenyList(**{"names": NOBODY.names, "dates_of_birth": BORN, name: (value,)})
        assert check(f"x {value} x", only) in {"known_name", "known_id"}
        assert scan_deny_list(f"x {value} x", only).blocked


def test_known_names_match_whole_words_only():
    subject = VisitDenyList(names=("Rose Ina Lee Sr", "Al IV"), dates_of_birth=BORN)
    for text in ("rosemary and sclerosed", "in a sleeve", "Bupropion SR and vancomycin IV", "also alone"):
        assert check(text, subject) is None
    for text in ("Rose", "ina", "Lee", "al", "the Lees", "roseina", "InaLee"):
        assert check(text, subject) == "known_name"


@pytest.mark.parametrize("text", ["delacruz", "de la cruz", "AnneMarie", "annemariedelacruz", "delacruzes", "Anne - Marie", "the Cruzes"])
def test_compound_names_match_run_together_and_plural(text):
    assert check(text, VisitDenyList(names=("Anne-Marie De La Cruz",), dates_of_birth=BORN)) == "known_name"


@pytest.mark.parametrize("names", [(), ("",), ("  ",), ("X",), ("Jr",), ("Quillon Marrowby", "X"), ("7",)])
def test_no_usable_name_refuses_even_clean_text(names):
    assert check("Synthorin three units", VisitDenyList(names=names, dates_of_birth=BORN)) == "subject_unknown"


def test_missing_subject_refuses_and_blank_extra_names_are_ignored():
    assert check("Synthorin three units", None) == "subject_unknown"
    assert check("Synthorin three units", VisitDenyList(names=("Quillon", ""), dates_of_birth=(*BORN, ""))) is None


@pytest.mark.parametrize("which", ["encounter_id", "patient_id", "visit_id"])
def test_encounter_ids_are_known_values(which):
    ids = {"encounter_id": "enc-aa", "patient_id": "pat-bb", "visit_id": "vis-cc"}
    encounter = EncounterIdentity(**ids)
    assert check(f"see {ids[which]}", encounter=encounter) == "known_id"
    assert check(f"see {ids[which]}") is None
    assert check("Synthorin three units", encounter=encounter) is None


def test_short_record_id_is_refused_only_when_labelled():
    encounter = EncounterIdentity("120", "3", "72")
    assert check("BP 120/80, 3 units, HR 72", encounter=encounter) is None
    assert check("PID 3", encounter=encounter) == "record_id"
    longer = EncounterIdentity("1203", "3", "72")
    assert check("dose 1203 units", encounter=longer) == "known_id"
    assert check("dose 11203 units", encounter=longer) is None


@pytest.mark.parametrize("change", [
    {"chart": {"meds": [{"drug": "Quillon", "dose": {"amount": 1.0, "unit": "units"}}]}},
    {"chart": {"meds": [{"drug": "Synthorin", "dose": {"amount": 1.0, "unit": "Quillon"}}]}},
    {"chart": {"allergies": ["Inventedcillin per Quillon"]}}, {"chart": {"problems": ["Quillon"]}},
    {"chart": {"quoted_vitals": ["Quillon 120/80"]}}, {"draft_item": {"value": "Quillon"}}, {"new_field": [{"deep": ["Quillon"]}]},
])
def test_every_text_field_at_any_depth_is_read(change):
    assert refusal(payload(**change), SUBJECT, None) == "known_name"


@pytest.mark.parametrize(("change", "kind"), [
    ({"chart": {"meds": [{"dose": {"amount": 1234567.0}}]}}, "known_id"), ({"new_field": 1234567}, "known_id"),
    ({"new_field": {"line_id": 1234567}}, "known_id"), ({"draft_item": {"line_id": 1234567}}, "known_id"),
    ({"cited_lines": [{"line_id": 1234567}]}, None), ({"draft_item": {"cites": [1234567]}}, None),
    ({"chart": {"meds": [{"dose": {"amount": 2400000.0}}]}}, None), ({"new_field": True}, None), ({"new_field": 0.125}, None),
])
def test_numbers_are_compared_with_known_values_except_line_numbers(change, kind):
    assert refusal(payload(**change), SUBJECT, None) == kind


@pytest.mark.parametrize("raw", [b"", b"{", b"\xff\xfe", b"Synthorin"])
def test_bytes_that_cannot_be_read_are_refused(raw):
    assert refusal(raw, SUBJECT, None) == "unreadable"


def test_a_repeated_key_cannot_hide_a_value():
    assert refusal(b'{"text": "Quillon", "text": "clean"}', SUBJECT, None) == "known_name"


@pytest.mark.parametrize("unbroken", ["a.", "a-", "1 ", "id-", "at ", "a", "9", "born ", "3 ", "3 feb ", "chart ", "name ", "Q", "1901 ", "12 ", "123-", "chart 12-", "syn-12-", "feb 3 ", "feb-", "1990-", "number ", "a1 2 ", "feb 3 4", "1-2 "])
def test_long_text_is_checked_quickly(unbroken):
    began = monotonic()
    check(unbroken * 20_000)
    assert monotonic() - began < 5


def test_refusal_kinds_hold_no_payload_text():
    assert all(re.fullmatch(r"[a-z_]+", kind) for kind in REFUSAL_KINDS)


@pytest.mark.parametrize("text", [
    "02 03 01", "february third forty eight", "01 Feb 3", "on Feb 3 he", "on 2/3 he", "on 8812 he", "on 123-456 he", "on 12-34-56 he",
    "chart 1234/5678", "on 1234 - 5678 he", "chart 1990-2005", "1234-5678 mg", "555/014/2233", "Quillon Marrowby said so",
    "Febuary 3 1901", "on 12 34 56 78 he", "on 12.34.56.78 he", "on 1234.5678 he", "chart 123-456 2 units", "1230-4560 2 units", "1235-4565 2 units", "chart 5445 818 2 units",
    "chart 2018 779 2 units", "120 345 780 2 units", "on 2015 987 he", "2015 980 650 today", "123 456 789 mg", "Feb 3 01 percent", "Feb 3 01.5",
])
def test_known_limits_are_on_record(text):
    """Not caught, as the module docstring says. A rule that starts to catch one must update both lists."""
    assert check(text) is None


@pytest.mark.parametrize("text", ["Quilon said so", "marowby", "qmarrowby", "Quill0n", "on 2/3 he"])
def test_known_limits_on_listed_values_are_on_record(text):
    assert check(text, SUBJECT) is None


@pytest.mark.parametrize("dates", [(), ("",), ("  ",), ("unknown",), ("1948",), ("27/11/1948",), ("1948-02-03", "sometime")])
def test_no_readable_date_of_birth_refuses_even_clean_text(dates):
    assert check("Synthorin three units", VisitDenyList(names=NOBODY.names, dates_of_birth=dates)) == "subject_unknown"
    assert check("Synthorin three units", VisitDenyList(names=NOBODY.names, dates_of_birth=BORN)) is None


def test_a_spoken_birthday_needs_the_listed_date_of_birth_or_a_cue():
    spoken = "february third forty eight"
    assert check(spoken) is None
    assert check(f"born {spoken}") == "date"
    assert check(spoken, VisitDenyList(names=NOBODY.names, dates_of_birth=("1948-02-03",))) == "known_id"


@pytest.mark.parametrize("reading", ["100-120", "400-600", "120 80", "1000-1500", "1000-2000", "150-200", "2-4", "0.5-1", "7.5", "75-125"])
def test_a_range_or_reading_before_another_amount_still_goes(reading):
    for lead in ("take", "BP", "glucose", "on March 3", "in 2019", "since Feb 3"):
        for after in ("3 times daily", "2 hours later", "2 units", "2-3 days", "2.5 mg", "10 mg twice", "mg", "5 %"):
            assert check(f"{lead} {reading} {after}") is None, (lead, reading, after)


@pytest.mark.parametrize("number", ["1234 5678", "1234-5678", "123-456-789", "12-345-678", "8812-4467", "9910 2034 11", "123 456 789", "12 345 678", "2015 987 654", "2024-123-456"])
def test_a_grouped_record_number_is_refused_whatever_follows(number):
    for after in ("", " today", ".", ", 2 units", " 2 units", " 2-3 units", " 2.5 mg", " 3 times daily", " and 10 mg"):
        assert check(f"on {number}{after}") is not None, after
