"""Fail-closed loader for dataset screenshots sent to a local vision model."""

from __future__ import annotations

from pathlib import Path

from .subject_fences import EvalFenceError

MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024
_SIGNATURES: dict[str, tuple[str, bytes]] = {
    ".png": ("image/png", b"\x89PNG\r\n\x1a\n"),
    ".jpg": ("image/jpeg", b"\xff\xd8\xff"),
    ".jpeg": ("image/jpeg", b"\xff\xd8\xff"),
}


class ScreenshotStore:
    """Reads PNG/JPEG files by relative name from one folder, and nothing outside it."""

    def __init__(self, root: Path) -> None:
        self._root = root.resolve()

    def load(self, ref: str | None) -> tuple[str, bytes]:
        """Return (mime type, bytes), or raise. A missing picture is never skipped."""
        if not ref:
            raise EvalFenceError("bad_screenshot", "step has no screenshot for the screenshot arm")
        if "://" in ref or Path(ref).is_absolute():
            raise EvalFenceError("bad_screenshot", f"screenshot must be a relative file path: {ref!r}")
        path = (self._root / ref).resolve()
        if not path.is_relative_to(self._root):
            raise EvalFenceError("bad_screenshot", f"screenshot is outside the dataset folder: {ref!r}")
        if path.suffix.lower() not in _SIGNATURES:
            raise EvalFenceError("bad_screenshot", f"screenshot must be PNG or JPEG: {ref!r}")
        if not path.is_file():
            raise EvalFenceError("bad_screenshot", f"screenshot file not found: {ref!r}")
        if path.stat().st_size > MAX_SCREENSHOT_BYTES:
            raise EvalFenceError("bad_screenshot", f"screenshot is larger than 10 MiB: {ref!r}")
        mime, signature = _SIGNATURES[path.suffix.lower()]
        data = path.read_bytes()
        if not data.startswith(signature):
            raise EvalFenceError("bad_screenshot", f"screenshot content is not {mime}: {ref!r}")
        return mime, data
