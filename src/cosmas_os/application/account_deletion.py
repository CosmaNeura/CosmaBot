"""Self-serve account deletion for Apple App Review 5.1.1(v).

Deletes only the signed-in human's login binding and personal connection
secrets. Practice-shared Box data and every other principal stay untouched.
"""

from __future__ import annotations

from datetime import UTC, datetime
from typing import Protocol
from uuid import uuid4

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from cosmas_os.domain.enums import PrincipalState, PrincipalType
from cosmas_os.domain.rules import AuthorizationError, DomainError
from cosmas_os.google_connection_models import GoogleConnectionAttempt, GoogleConnectionCredential
from cosmas_os.microsoft_connection_models import (
    MicrosoftConnectionAttempt,
    MicrosoftConnectionCredential,
)
from cosmas_os.models import (
    AccountDeleteIntent,
    AuditEvent,
    BoxContext,
    CoreCaptureAccount,
    ExternalIdentity,
    Principal,
    SchedulingAccount,
)
from cosmas_os.scheduling_login_models import (
    SchedulingLoginAttempt,
    SchedulingLoginCredential,
)

CONFIRM_PHRASE = "delete_my_account"
# Stable client-facing detail when Clerk Backend delete cannot run (missing secret).
NOT_CONFIGURED = "account deletion is not configured"
OWNER_TRANSFER_REQUIRED = "transfer ownership before deleting this owner account"
SUBJECT_SET_CHANGED = "account deletion is temporarily unavailable"


class AccountDeletionError(DomainError):
    """The signed-in user cannot complete account deletion safely."""


class ClerkUserDeletionPort(Protocol):
    def require_user(self, subject: str) -> dict: ...

    def delete_user(self, subject: str) -> None: ...

    # Optional: prefer lookup_user when present (None = Clerk 404).
    # def lookup_user(self, subject: str) -> dict | None: ...


def _now() -> datetime:
    return datetime.now(UTC)


def _wipe_personal_connection(session: Session, account_id: str) -> None:
    credential = session.get(GoogleConnectionCredential, account_id)
    if credential is not None and credential.status != "disconnected":
        credential.status = "disconnected"
        credential.sealed = None
        credential.refresh_id = None
    for attempt in session.scalars(
        select(GoogleConnectionAttempt).where(
            GoogleConnectionAttempt.account_id == account_id,
            GoogleConnectionAttempt.status.in_(("pending", "exchanging")),
        )
    ):
        attempt.status = "failed"
        attempt.sealed = None

    ms_credential = session.get(MicrosoftConnectionCredential, account_id)
    if ms_credential is not None and ms_credential.status != "disconnected":
        ms_credential.status = "disconnected"
        ms_credential.sealed = None
        ms_credential.refresh_id = None
    for attempt in session.scalars(
        select(MicrosoftConnectionAttempt).where(
            MicrosoftConnectionAttempt.account_id == account_id,
            MicrosoftConnectionAttempt.status.in_(("pending", "exchanging")),
        )
    ):
        attempt.status = "failed"
        attempt.sealed = None

    for capture in session.scalars(
        select(CoreCaptureAccount).where(
            CoreCaptureAccount.external_identity_id == account_id,
            CoreCaptureAccount.revoked_at.is_(None),
        )
    ):
        capture.revoked_at = _now()
    active_attempt_statuses = ("pending", "exchanging")
    for scheduling in session.scalars(
        select(SchedulingAccount).where(
            SchedulingAccount.external_identity_id == account_id,
        )
    ):
        login_credential = session.get(SchedulingLoginCredential, scheduling.id)
        if login_credential is not None:
            login_credential.status = "disconnected"
            login_credential.sealed = None
            login_credential.refresh_id = None
        for attempt in session.scalars(
            select(SchedulingLoginAttempt).where(
                SchedulingLoginAttempt.account_id == scheduling.id,
                or_(
                    SchedulingLoginAttempt.status.in_(active_attempt_statuses),
                    SchedulingLoginAttempt.sealed.is_not(None),
                ),
            )
        ):
            if attempt.status in active_attempt_statuses:
                attempt.status = "failed"
            attempt.sealed = None
        if scheduling.revoked_at is None:
            scheduling.revoked_at = _now()


def _ensure_delete_intents(
    session: Session,
    *,
    box_id: str,
    principal_id: str,
    subjects: list[str],
) -> None:
    """Commit durable per-subject delete intents after confirm, before wipe/delete."""
    for subject in subjects:
        existing = session.scalar(
            select(AccountDeleteIntent).where(
                AccountDeleteIntent.box_id == box_id,
                AccountDeleteIntent.principal_id == principal_id,
                AccountDeleteIntent.provider == "clerk",
                AccountDeleteIntent.subject == subject,
            )
        )
        if existing is None:
            session.add(
                AccountDeleteIntent(
                    box_id=box_id,
                    principal_id=principal_id,
                    provider="clerk",
                    subject=subject,
                )
            )
    session.commit()


def _has_delete_intent(
    session: Session,
    *,
    box_id: str,
    principal_id: str,
    subject: str,
) -> bool:
    return (
        session.scalar(
            select(AccountDeleteIntent.id).where(
                AccountDeleteIntent.box_id == box_id,
                AccountDeleteIntent.principal_id == principal_id,
                AccountDeleteIntent.provider == "clerk",
                AccountDeleteIntent.subject == subject,
            )
        )
        is not None
    )


def _confirm_clerk_subjects(
    session: Session,
    clerk: ClerkUserDeletionPort,
    *,
    box_id: str,
    principal_id: str,
    subjects: list[str],
) -> None:
    """Confirm each subject exists, or accept 404 only when durable intent exists."""
    for subject in subjects:
        lookup = getattr(clerk, "lookup_user", None)
        if callable(lookup):
            found = lookup(subject)
            if found is not None:
                continue
            if _has_delete_intent(
                session, box_id=box_id, principal_id=principal_id, subject=subject
            ):
                continue
            # No intent: same EnrollmentError require_user would raise (no second GET).
            from cosmas_os.enrollment.domain import EnrollmentError

            raise EnrollmentError(
                "provisioning_identity_unavailable",
                "Practice identity setup can be retried safely.",
                503,
            )
        # No lookup_user: require_user only. Do not treat arbitrary errors as
        # success when an intent exists (fail-closed for ports without lookup).
        clerk.require_user(subject)


def _refuse_if_owner_with_teammates(session: Session, *, box_id: str, actor: Principal) -> None:
    """Fail closed when deleting an owner would leave the practice without an owner."""
    if not actor.is_owner:
        return
    other_active_humans = session.scalar(
        select(func.count())
        .select_from(Principal)
        .where(
            Principal.box_id == box_id,
            Principal.id != actor.id,
            Principal.principal_type == PrincipalType.HUMAN.value,
            Principal.state == PrincipalState.ACTIVE.value,
            Principal.tombstoned_at.is_(None),
        )
    ) or 0
    if other_active_humans > 0:
        raise AccountDeletionError(OWNER_TRANSFER_REQUIRED)


def _lock_delete_target(
    session: Session,
    *,
    box_id: str,
    principal_id: str,
    external_identity_id: str | None,
) -> tuple[BoxContext, Principal, list[ExternalIdentity], list[ExternalIdentity], list[str]]:
    """Lock box/principal/bindings and enforce delete preconditions under FOR UPDATE.

    Box lock serialises against ownership transfer and member enrolment, which
    also take BoxContext FOR UPDATE. Re-run after every intent commit.
    """
    box = session.scalar(select(BoxContext).where(BoxContext.id == box_id).with_for_update())
    actor = session.scalar(
        select(Principal)
        .where(Principal.id == principal_id, Principal.box_id == box_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if box is None or actor is None:
        raise AuthorizationError("account deletion is unavailable")
    if (
        actor.principal_type != PrincipalType.HUMAN.value
        or actor.state != PrincipalState.ACTIVE.value
        or actor.tombstoned_at is not None
    ):
        raise AuthorizationError("account deletion is unavailable")

    bindings = list(
        session.scalars(
            select(ExternalIdentity)
            .where(
                ExternalIdentity.principal_id == actor.id,
                ExternalIdentity.box_id == box_id,
            )
            .with_for_update()
        )
    )
    if not bindings:
        raise AuthorizationError("account deletion is unavailable")
    if external_identity_id is not None and not any(b.id == external_identity_id for b in bindings):
        raise AuthorizationError("account deletion is unavailable")

    active_bindings = [b for b in bindings if b.active]
    if not active_bindings:
        raise AuthorizationError("account deletion is unavailable")

    _refuse_if_owner_with_teammates(session, box_id=box_id, actor=actor)

    clerk_subjects = sorted({b.subject for b in active_bindings if b.provider == "clerk"})
    return box, actor, bindings, active_bindings, clerk_subjects


def delete_own_account(
    session: Session,
    *,
    box_id: str,
    principal_id: str,
    external_identity_id: str | None,
    confirm: str,
    clerk: ClerkUserDeletionPort | None,
) -> dict[str, str]:
    """Delete the caller's CosmaBot account data and Clerk login.

    Requires an explicit confirm phrase. Never deletes another principal or
    practice-shared records (patients, tickets, appointments, other users).
    """

    if confirm != CONFIRM_PHRASE:
        raise AccountDeletionError("account deletion requires explicit confirmation")

    box, actor, bindings, active_bindings, clerk_subjects = _lock_delete_target(
        session,
        box_id=box_id,
        principal_id=principal_id,
        external_identity_id=external_identity_id,
    )
    confirmed_subjects = list(clerk_subjects)

    if clerk is None and clerk_subjects:
        # Fail closed before any local wipe or Clerk HTTP call.
        raise AccountDeletionError(NOT_CONFIGURED)

    if clerk is not None and clerk_subjects:
        # Confirm before recording intent: a first-attempt wrong-instance 404 must
        # not become acceptable merely because we wrote an intent row.
        _confirm_clerk_subjects(
            session,
            clerk,
            box_id=box_id,
            principal_id=principal_id,
            subjects=clerk_subjects,
        )
        # Durable intent after confirm, before wipe/Clerk delete: survives a later
        # commit failure so retry can accept Clerk 404 for already-deleted subjects.
        _ensure_delete_intents(
            session,
            box_id=box_id,
            principal_id=principal_id,
            subjects=clerk_subjects,
        )
        # Intent commit drops FOR UPDATE locks. Re-lock and re-run every guard
        # (owner/teammate, principal type, binding set) before wipe/Clerk delete.
        box, actor, bindings, active_bindings, clerk_subjects = _lock_delete_target(
            session,
            box_id=box_id,
            principal_id=principal_id,
            external_identity_id=external_identity_id,
        )
        if clerk_subjects != confirmed_subjects:
            # Binding added/removed in the gap would skip confirm/intent.
            raise AccountDeletionError(SUBJECT_SET_CHANGED)

    try:
        for binding in bindings:
            _wipe_personal_connection(session, binding.id)
            binding.active = False

        # T2a: remove owner transcription blobs/rows before tombstone.
        from cosmas_os.application import independent_transcription as independent_tx
        from cosmas_os.application import services as svc

        independent_tx.wipe_owner_transcription_data(
            session, box_id=box_id, owner_id=actor.id, blob=svc.Container(session).blob
        )

        actor.state = PrincipalState.TOMBSTONED.value
        actor.tombstoned_at = _now()
        actor.display_name = "Deleted account"
        actor.is_owner = False

        session.add(
            AuditEvent(
                box_id=box_id,
                aggregate_type="principal",
                aggregate_id=actor.id,
                event_type="account.deleted",
                actor_principal_id=actor.id,
                approved_by_principal_id=actor.id,
                correlation_id=str(uuid4()),
                outcome="deleted",
                detail={
                    "provider": "clerk",
                    "subjects": clerk_subjects,
                    "external_identity_ids": [b.id for b in bindings],
                },
            )
        )
        session.flush()

        if clerk is not None:
            for subject in clerk_subjects:
                clerk.delete_user(subject)

        session.commit()
    except Exception:
        session.rollback()
        raise

    return {"status": "deleted"}
