"""Synthetic control mapping and receipt proof over the existing F-8 ledger."""

import re
import unicodedata
from collections import Counter
from collections.abc import Callable, Mapping
from dataclasses import asdict, dataclass

from sqlalchemy import select
from sqlalchemy.orm import Session

from cosmas_os.application.fill_ticket import (
    ACTION,
    ADAPTER,
    LANE,
    EncounterIdentity,
    FillEffectReceipt,
    FillLedgerError,
    FillTicket,
    FillTicketBindingError,
    ScreenReadIdentity,
    approve_fill_revision,
    produce_fill_ticket,
)
from cosmas_os.domain.enums import DecisionKind, OperationStatus, PrincipalState, PrincipalType
from cosmas_os.domain.hashing import payload_hash
from cosmas_os.models import ActionRevision, AuditEvent, Decision, Operation, Principal, Ticket
from cosmas_os.ports.ehr_reads import PrivateItem

from .pipeline import Dose, DraftVersions, Run, candidate_binding

FORBIDDEN_LABEL = re.compile(
    r"\b(?:(?:e|co|counter)[ -]?)?sign(?:s|ed|er|ers|ing|off|ature|atures)?\b"
    r"|\bpass[ -]?(?:word|code|phrase)s?\b"
    r"|\b(?:epcs|pin|mfa|2[ -]?fa|otp|save|submit|send)\b"
    r"|one[ -]?time|multi[ -]?factor|two[ -]?factor|authenticator|verification[ -]code",
    re.IGNORECASE,
)
CAMEL_BOUNDARY = re.compile(r"(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])")
FILL_ROLES = frozenset({"textbox", "textarea"})


@dataclass(frozen=True)
class Control:
    slot: str
    control_id: str
    role: str
    label: str
    action: str = "fill"


@dataclass(frozen=True)
class Screen:
    patient_id: str
    visit_id: str
    kind: str
    controls: tuple[Control, ...]

    def identity(self) -> ScreenReadIdentity:
        descriptors = [asdict(control) for control in sorted(self.controls, key=lambda control: control.slot)]
        return ScreenReadIdentity(self.patient_id, self.visit_id, self.kind, payload_hash(descriptors))


@dataclass(frozen=True)
class DoseChange:
    slot: str
    chart: Dose
    draft: Dose


@dataclass(frozen=True)
class StagedFill:
    ticket: FillTicket
    dose_changes: tuple[DoseChange, ...]


@dataclass(frozen=True)
class ApprovalPanel:
    revision_id: str
    payload_hash: str
    fields: tuple[tuple[str, str], ...]
    dose_changes: tuple[DoseChange, ...]
    encounter: EncounterIdentity


def _label_forbidden(label: str) -> bool:
    normalized = unicodedata.normalize("NFKC", label).replace("_", " ")
    plain = " ".join(normalized.split())
    separated = CAMEL_BOUNDARY.sub(" ", plain)
    return any(FORBIDDEN_LABEL.search(form) is not None for form in (plain, separated))


def _controls(
    screen: Screen, field_slots: set[str], allowed: Mapping[str, Control],
) -> dict[str, Control]:
    slots = Counter(control.slot for control in screen.controls)
    identities = Counter(control.control_id for control in screen.controls)
    matches = {
        control.slot: control for control in screen.controls
        if control.slot in field_slots
        and slots[control.slot] == identities[control.control_id] == 1
        and control.slot.startswith("slot_")
        and control.control_id.strip()
        and control.role in FILL_ROLES
        and control.label.strip()
        and not _label_forbidden(control.label)
        and control.action == "fill"
        and allowed.get(control.slot) == control
    }
    if matches.keys() != field_slots:
        raise FillLedgerError("synthetic screen control mapping changed or is forbidden")
    return matches


def stage_fields(
    versions: DraftVersions, run: Run, *, item_slots: Mapping[str, str],
    encounter: EncounterIdentity, screen: Screen, allowed: Mapping[str, Control], verified_visit: PrivateItem,
    item_handle: str,
) -> StagedFill | None:
    draft = versions.get(run.draft_version)
    if draft.encounter != encounter:
        raise FillLedgerError("synthetic draft encounter binding changed")
    if run.draft_hash != draft.digest:
        raise FillLedgerError("draft version content changed")
    counts = Counter(result.item_id for result in run.results)
    item_ids = {item.item_id: item.kind for item in draft.items}
    fields: dict[str, str] = {}
    dose_changes: list[DoseChange] = []
    for result in run.results:
        slot = item_slots.get(result.item_id)
        if (
            slot is None or result.decision != "accepted" or result.item_id in run.holds
            or counts[result.item_id] != 1
        ):
            continue
        candidate = result.candidate
        if (
            candidate is None or result.candidate_hash != candidate.digest
            or result.binding_hash != candidate_binding(
                result.item_id, draft.version, candidate.digest, result.chart_dose, result.draft_dose,
            )
            or result.draft_version != draft.version or candidate.kind != item_ids.get(result.item_id)
            or slot in fields
        ):
            raise FillLedgerError("accepted item binding changed")
        fields[slot] = candidate.value
        if result.chart_dose is not None and result.draft_dose is not None and result.chart_dose != result.draft_dose:
            dose_changes.append(DoseChange(slot, result.chart_dose, result.draft_dose))
    if not fields:
        return None
    _controls(screen, set(fields), allowed)
    ticket = produce_fill_ticket(
        transcript_version=draft.version, encounter=encounter, screen_read=screen.identity(),
        verified_visit=verified_visit, item_handle=item_handle, fields=fields,
    )
    return StagedFill(ticket, tuple(sorted(dose_changes, key=lambda change: change.slot)))


def review_panel(session: Session, revision_id: str, staged: StagedFill) -> ApprovalPanel:
    revision = session.get(ActionRevision, revision_id, populate_existing=True)
    if (
        revision is None or revision.action_type != ACTION
        or payload_hash(revision.payload) != revision.payload_hash
        or revision.payload.get("fill_ticket") != staged.ticket.as_dict()
    ):
        raise FillLedgerError("invalid synthetic panel revision")
    return ApprovalPanel(
        revision.id, revision.payload_hash, tuple(sorted(staged.ticket.fields.items())), staged.dose_changes,
        EncounterIdentity(**staged.ticket.encounter),
    )


def approve_panel(
    session: Session, panel: ApprovalPanel, staged: StagedFill, *, box_id: str, human_id: str,
) -> Operation:
    revision = session.get(ActionRevision, panel.revision_id)
    if revision is None:
        raise FillLedgerError("synthetic panel revision missing")
    ticket = session.get(Ticket, revision.ticket_id, with_for_update=True, populate_existing=True)
    if ticket is None or review_panel(session, panel.revision_id, staged) != panel:
        raise FillLedgerError("synthetic panel payload changed")
    return approve_fill_revision(
        session, box_id=box_id, actor_id=human_id, revision_id=panel.revision_id,
        expected_revision_id=panel.revision_id,
    )


class SyntheticFill:
    """FillEffectPort for a single worktree-local synthetic screen and session."""

    def __init__(
        self, session: Session, *, current_screen: Callable[[], Screen],
        allowed: Mapping[str, Control], after_write: Callable[[], None] | None = None,
    ) -> None:
        self._session = session
        self._current_screen = current_screen
        self._allowed = dict(allowed)
        self._after_write = after_write
        self._receipts: dict[str, FillEffectReceipt] = {}
        self.writes: list[dict[str, str]] = []
        self.dispatch_calls = 0

    def lookup(self, operation_id: str) -> FillEffectReceipt | None:
        return self._receipts.get(operation_id)

    def dispatch(self, *, operation_id: str, request_hash: str) -> FillEffectReceipt:
        self.dispatch_calls += 1
        prior = self.lookup(operation_id)
        if prior is not None and prior.status == "succeeded":
            if prior.request_hash != request_hash:
                raise FillLedgerError("synthetic receipt hash changed")
            return prior
        self._receipts.pop(operation_id, None)

        try:
            write = self._validated_write(operation_id, request_hash)
        except (FillLedgerError, FillTicketBindingError):
            refusal = FillEffectReceipt(operation_id, request_hash, "failed")
            self._receipts[operation_id] = refusal
            return refusal
        self.writes.append(write)
        receipt = FillEffectReceipt(operation_id, request_hash, "succeeded", f"synthetic:{operation_id}")
        self._receipts[operation_id] = receipt
        if self._after_write is not None:
            self._after_write()
        return receipt

    def _validated_write(self, operation_id: str, request_hash: str) -> dict[str, str]:
        session = self._session
        op = session.get(Operation, operation_id, populate_existing=True)
        if op is None or op.adapter != ADAPTER or op.status != OperationStatus.RUNNING.value:
            raise FillLedgerError("synthetic fill operation is not running")
        ticket = session.get(Ticket, op.ticket_id, populate_existing=True, with_for_update=True)
        revision = session.get(ActionRevision, op.action_revision_id, populate_existing=True)
        if (
            ticket is None or revision is None or revision.ticket_id != ticket.id
            or not op.box_id == ticket.box_id == revision.box_id
            or ticket.lane != LANE or ticket.current_revision_id != revision.id or revision.invalidated
            or revision.action_type != ACTION or payload_hash(revision.payload) != revision.payload_hash
            or request_hash != payload_hash({
                "box_id": revision.box_id, "action_revision_id": revision.id,
                "payload_hash": revision.payload_hash,
            })
        ):
            raise FillLedgerError("synthetic revision binding changed")
        approved = session.scalar(
            select(Decision.actor_principal_id)
            .join(Principal, Principal.id == Decision.actor_principal_id)
            .join(AuditEvent, AuditEvent.action_revision_id == Decision.action_revision_id)
            .where(
                Decision.ticket_id == ticket.id,
                Decision.box_id == ticket.box_id,
                Decision.action_revision_id == revision.id,
                Decision.kind == DecisionKind.APPROVE.value,
                Principal.box_id == ticket.box_id,
                Principal.principal_type == PrincipalType.HUMAN.value,
                Principal.state == PrincipalState.ACTIVE.value,
                AuditEvent.box_id == ticket.box_id,
                AuditEvent.event_type == "decision.approved",
                AuditEvent.approved_by_principal_id == Principal.id,
                AuditEvent.payload_hash == revision.payload_hash,
            )
        )
        if approved is None:
            raise FillLedgerError("synthetic fill approval missing")
        data = dict(revision.payload["fill_ticket"])
        if data.pop("fill_ticket_hash") != payload_hash(data):
            raise FillLedgerError("synthetic ticket hash changed")
        current = self._current_screen()
        if asdict(current.identity()) != data["screen_read"]:
            raise FillLedgerError("synthetic screen identity changed")
        fields: dict[str, str] = data["fields"]
        controls = _controls(current, set(fields), self._allowed)
        return {controls[slot].control_id: value for slot, value in fields.items()}
