"""Synthetic fill side-effect port for the server-side ledger adapter.

The browser extension performs the actual DOM fill. The server records
dispatch/receipt identity so unclear outcomes can be reconciled instead of
blindly retried. In-memory only — no production or staging table.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass
from typing import Literal, Protocol

EffectStatus = Literal["succeeded", "unknown", "failed"]


@dataclass(frozen=True)
class FillEffectReceipt:
    operation_id: str
    request_hash: str
    status: EffectStatus
    external_reference: str | None = None


class FillEffectPort(Protocol):
    def dispatch(self, *, operation_id: str, request_hash: str) -> FillEffectReceipt:
        """Perform (or simulate) the side effect after the ledger attempt is durable."""
        ...

    def lookup(self, operation_id: str) -> FillEffectReceipt | None:
        """Return a prior receipt for reconciliation; None means still unconfirmed."""
        ...


class InMemoryFillEffect:
    """Local synthetic effect store. Never talks to a browser or network."""

    def __init__(self, *, mode: Literal["succeed", "unknown", "fail"] = "succeed") -> None:
        self._mode = mode
        self._lock = threading.Lock()
        self._receipts: dict[str, FillEffectReceipt] = {}
        self.dispatch_calls = 0

    def set_mode(self, mode: Literal["succeed", "unknown", "fail"]) -> None:
        self._mode = mode

    def dispatch(self, *, operation_id: str, request_hash: str) -> FillEffectReceipt:
        with self._lock:
            self.dispatch_calls += 1
            prior = self._receipts.get(operation_id)
            if prior is not None:
                if prior.request_hash != request_hash:
                    raise ValueError("fill effect receipt binding mismatch")
                return prior
            if self._mode == "succeed":
                receipt = FillEffectReceipt(
                    operation_id=operation_id,
                    request_hash=request_hash,
                    status="succeeded",
                    external_reference=f"synth-fill:{operation_id}",
                )
            elif self._mode == "unknown":
                # Record an unconfirmed outcome so reconcile can look it up later
                # only after an explicit confirm_unknown; until then lookup is empty
                # for the unknown-without-receipt path, or we store unknown.
                receipt = FillEffectReceipt(
                    operation_id=operation_id,
                    request_hash=request_hash,
                    status="unknown",
                    external_reference=None,
                )
            else:
                receipt = FillEffectReceipt(
                    operation_id=operation_id,
                    request_hash=request_hash,
                    status="failed",
                    external_reference=None,
                )
            self._receipts[operation_id] = receipt
            return receipt

    def lookup(self, operation_id: str) -> FillEffectReceipt | None:
        with self._lock:
            return self._receipts.get(operation_id)

    def confirm_unknown_as_succeeded(self, operation_id: str) -> None:
        """Test helper: an external observer later proves the dispatch succeeded."""
        with self._lock:
            prior = self._receipts.get(operation_id)
            if prior is None or prior.status != "unknown":
                raise ValueError("no unknown receipt to confirm")
            self._receipts[operation_id] = FillEffectReceipt(
                operation_id=operation_id,
                request_hash=prior.request_hash,
                status="succeeded",
                external_reference=f"synth-fill:{operation_id}",
            )

    def inject_receipt(self, receipt: FillEffectReceipt) -> None:
        """Test helper: plant a receipt without dispatch (crash-after-effect cases)."""
        with self._lock:
            self._receipts[receipt.operation_id] = receipt
