"""De-identify and abstract: strip identifiers; render from templates only (§3.12)."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from cosmas_os.domain.hashing import payload_hash
from cosmas_os.log_scrub import scrub_text

from .topics import (
    ALLOWED_TAGS,
    TEMPLATES,
    TOPIC_DEFAULT_TEMPLATE,
)


class AbstractError(ValueError):
    """Abstractor refusal — never emit free text or unknown tags."""


@dataclass(frozen=True)
class AbstractRecord:
    """Internal record. Stays on our side; only the rendered query crosses."""

    request_id: str
    door: str
    topic_code: str
    act_code: str
    template_id: str
    tags: tuple[str, ...]
    item_ref: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "request_id": self.request_id,
            "door": self.door,
            "topic_code": self.topic_code,
            "act_code": self.act_code,
            "template_id": self.template_id,
            "tags": list(self.tags),
            "item_ref": self.item_ref,
        }

    @property
    def abstract_key(self) -> str:
        """Cache / ledger key: abstracted question only, never raw text."""
        return payload_hash(
            {
                "template_id": self.template_id,
                "tags": sorted(self.tags),
                "tool": "search",
            }
        )


def render_question(template_id: str, tags: list[str] | tuple[str, ...]) -> str:
    """Render the abstract question from a template. Never copies visit free text."""
    if template_id not in TEMPLATES:
        raise AbstractError("unknown_template")
    unknown = [tag for tag in tags if tag not in ALLOWED_TAGS]
    if unknown:
        raise AbstractError("unknown_tag")
    # Tags affect which template variant we pick; the rendered string is always
    # from TEMPLATES — no free text interpolation of tag values into the query.
    _ = sorted(tags)
    return TEMPLATES[template_id]


def deidentify_and_abstract(
    *,
    topic_code: str,
    door: str,
    item_ref: str,
    act_code: str | None = None,
    tags: list[str] | None = None,
    template_id: str | None = None,
    raw_note: str | None = None,
) -> tuple[AbstractRecord, str]:
    """Build the internal record and rendered abstract question.

    ``raw_note`` is accepted only to prove it is never copied into the question.
    """
    if topic_code not in TOPIC_DEFAULT_TEMPLATE:
        raise AbstractError("unknown_topic")
    chosen_template = template_id or TOPIC_DEFAULT_TEMPLATE[topic_code]
    if act_code == "elective_sterilization" and topic_code == "STERILIZATION":
        chosen_template = "sterilization.elective.v1"
    tag_list = list(tags or [])
    if topic_code == "STERILIZATION" and "permanent_effect" not in tag_list:
        tag_list.append("permanent_effect")
    question = render_question(chosen_template, tag_list)
    # Defense: scrubbed note must not appear in the question (no free-text path).
    if raw_note:
        scrubbed = scrub_text(raw_note)
        if scrubbed and scrubbed in question:
            raise AbstractError("raw_note_leak")
        # Even unscrubbed fragments must not appear.
        for fragment in _canary_fragments(raw_note):
            if fragment and fragment.lower() in question.lower():
                raise AbstractError("raw_note_leak")
    record = AbstractRecord(
        request_id=str(uuid4()),
        door=door,
        topic_code=topic_code,
        act_code=act_code or "generic",
        template_id=chosen_template,
        tags=tuple(sorted(set(tag_list))),
        item_ref=item_ref,
    )
    return record, question


def _canary_fragments(raw_note: str) -> list[str]:
    """Pull likely identifier-shaped tokens from a synthetic note for leak checks."""
    parts: list[str] = []
    for token in raw_note.replace(",", " ").replace(".", " ").split():
        cleaned = token.strip()
        if len(cleaned) >= 3 and any(ch.isdigit() for ch in cleaned):
            parts.append(cleaned)
        if cleaned[:1].isupper() and cleaned[1:].islower() and len(cleaned) >= 4:
            parts.append(cleaned)
    return parts
