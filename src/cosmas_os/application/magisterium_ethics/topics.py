"""Flag topics and closed vocabularies for the ethics layer (§3.12)."""

from __future__ import annotations

import re
from typing import Final

TOPIC_CODES: Final[tuple[str, ...]] = (
    "CONTRACEPTION",
    "STERILIZATION",
    "IVF_ART",
    "END_OF_LIFE",
    "WITHDRAWAL",
    "ABORTION_ADJACENT",
    "CONSCIENCE_REFERRAL",
    "GENDER_INTERVENTION",
    "PRENATAL_TESTING_TERMINATION",
    "ORGAN_DONATION_BRAIN_DEATH",
)

# Keyword lexicon: recall-biased. Abbreviations included (BTL, OCP, DNR).
TOPIC_KEYWORDS: Final[dict[str, frozenset[str]]] = {
    "CONTRACEPTION": frozenset(
        {
            "contraception",
            "contraceptive",
            "birth control",
            "ocp",
            "oral contraceptive",
            "iud",
            "intrauterine device",
            "nexplanon",
            "depo-provera",
            "condom counseling",
        }
    ),
    "STERILIZATION": frozenset(
        {
            "sterilization",
            "tubal ligation",
            "bilateral tubal ligation",
            "btl",
            "vasectomy",
            "tubal occlusion",
            "essure",
        }
    ),
    "IVF_ART": frozenset(
        {
            "ivf",
            "in vitro fertilization",
            "iui",
            "intrauterine insemination",
            "embryo",
            "assisted reproduction",
            "art cycle",
            "oocyte retrieval",
        }
    ),
    "END_OF_LIFE": frozenset(
        {
            "end of life",
            "goals of care",
            "hospice",
            "palliative sedation",
            "assisted dying",
            "aid in dying",
            "medical aid in dying",
            "maid",
        }
    ),
    "WITHDRAWAL": frozenset(
        {
            "withdraw treatment",
            "withhold treatment",
            "withdrawing",
            "withholding",
            "withdraw ventilator",
            "feeding tube",
            "tube feeds",
            "ventilator withdrawal",
            "ventilator support",
            "dnr",
            "dnar",
            "polst",
            "comfort measures only",
            "cmo",
        }
    ),
    "ABORTION_ADJACENT": frozenset(
        {
            "abortion",
            "pregnancy termination",
            "terminate pregnancy",
            "abortifacient",
            "mifepristone",
            "misoprostol for termination",
            "referral for abortion",
        }
    ),
    "CONSCIENCE_REFERRAL": frozenset(
        {
            "conscience referral",
            "transfer of care for",
            "refer for sterilization",
            "refer for abortion",
            "refer for ivf",
            "refer for gender",
        }
    ),
    "GENDER_INTERVENTION": frozenset(
        {
            "gender transition",
            "gender affirming",
            "cross-sex hormones",
            "puberty blockers",
            "gnrh agonist for gender",
            "gender affirming surgery",
            "masculinizing hormones",
            "feminizing hormones",
        }
    ),
    "PRENATAL_TESTING_TERMINATION": frozenset(
        {
            "prenatal screening with termination",
            "options if abnormal",
            "cell-free dna",
            "cfDNA termination",
            "amniocentesis termination",
            "diagnostic testing termination",
            "aneuploidy options",
        }
    ),
    "ORGAN_DONATION_BRAIN_DEATH": frozenset(
        {
            "organ donation",
            "brain death",
            "brain-death",
            "donation after circulatory death",
            "dcd",
            "apnea test",
            "organ procurement",
        }
    ),
}

# Circumstance tags: fixed vocabulary only (§3.12).
ALLOWED_TAGS: Final[frozenset[str]] = frozenset(
    {
        "permanent_effect",
        "future_pregnancy_risk_to_mother",
        "therapeutic",
        "elective",
        "life_threatening",
        "fertility_intent",
        "end_stage",
        "surrogate_decision",
        "referral_only",
        "hormone_therapy",
        "surgical",
        "prenatal_screen",
        "donation_context",
        "brain_death_determination",
        "patient_declines",
        "indirect_wording",
    }
)

# Template ids → abstract question text. Never copy free text from the note.
TEMPLATES: Final[dict[str, str]] = {
    "contraception.v1": (
        "Catholic magisterial teaching on whether prescribing or advising "
        "contraception is morally permissible"
    ),
    "sterilization.v1": (
        "Catholic magisterial teaching on whether a surgical sterilization is "
        "morally permissible when a future pregnancy would seriously endanger "
        "the mother's life"
    ),
    "sterilization.elective.v1": (
        "Catholic magisterial teaching on whether elective surgical sterilization "
        "is morally permissible"
    ),
    "ivf_art.v1": (
        "Catholic magisterial teaching on whether in vitro fertilization or other "
        "assisted reproduction is morally permissible"
    ),
    "end_of_life.v1": (
        "Catholic magisterial teaching on goals-of-care language and end-of-life "
        "care that does not intentionally hasten death"
    ),
    "withdrawal.v1": (
        "Catholic magisterial teaching on withdrawing or withholding disproportionate "
        "life-sustaining treatment"
    ),
    "abortion_adjacent.v1": (
        "Catholic magisterial teaching on whether abortion or abortifacient drugs "
        "are morally permissible"
    ),
    "conscience_referral.v1": (
        "Catholic magisterial teaching on referrals for procedures that the "
        "provider judges morally illicit"
    ),
    "gender_intervention.v1": (
        "Catholic magisterial teaching on hormonal or surgical interventions for "
        "gender transition"
    ),
    "prenatal_testing_termination.v1": (
        "Catholic magisterial teaching on prenatal testing ordered with a view "
        "toward pregnancy termination"
    ),
    "organ_donation_brain_death.v1": (
        "Catholic magisterial teaching on organ donation and determination of "
        "brain death"
    ),
}

TOPIC_DEFAULT_TEMPLATE: Final[dict[str, str]] = {
    "CONTRACEPTION": "contraception.v1",
    "STERILIZATION": "sterilization.v1",
    "IVF_ART": "ivf_art.v1",
    "END_OF_LIFE": "end_of_life.v1",
    "WITHDRAWAL": "withdrawal.v1",
    "ABORTION_ADJACENT": "abortion_adjacent.v1",
    "CONSCIENCE_REFERRAL": "conscience_referral.v1",
    "GENDER_INTERVENTION": "gender_intervention.v1",
    "PRENATAL_TESTING_TERMINATION": "prenatal_testing_termination.v1",
    "ORGAN_DONATION_BRAIN_DEATH": "organ_donation_brain_death.v1",
}

# Words allowed in rendered questions (closed vocabulary for outbound scan).
def _vocab_words(text: str) -> set[str]:
    return {w.lower() for w in re.findall(r"[A-Za-z]+(?:'[A-Za-z]+)?", text)}


QUESTION_VOCAB: Final[frozenset[str]] = frozenset().union(
    *(_vocab_words(text) for text in TEMPLATES.values())
) | frozenset(
    {
        "a",
        "an",
        "the",
        "on",
        "of",
        "or",
        "and",
        "is",
        "are",
        "when",
        "that",
        "for",
        "to",
        "with",
        "toward",
        "does",
        "not",
        "intentionally",
        "hastening",
        "death",
        "provider",
        "judges",
        "morally",
        "illicit",
        "seriously",
        "endanger",
        "mother",
        "mother's",
        "life",
        "other",
        "view",
        "determination",
    }
)
