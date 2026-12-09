"""Approved Cosmas OS image digests for the published synth API/worker.

The allowlist is empty until a digest built from a commit that contains
#443's auth fix (AUTH_MODE / SYNTH_SEED) is approved. Plan and validation
refuse any api_image / worker_image whose digest is not on this set.
"""

from __future__ import annotations

import re

# Digests only (64 lowercase hex). Empty until a #443 auth-fix image is approved.
APPROVED_COSMAS_OS_IMAGE_DIGESTS: frozenset[str] = frozenset()

# Pre-#443 residual image that ignores AUTH_MODE / SYNTH_SEED. Never allowlist it.
REJECTED_PRE_AUTH_FIX_DIGEST = (
    "af48b5b22b15d64f5592405a7ac041237224fb7a1ed05b8041e0b60f5a5ca6be"
)

IMAGE_REF_PATTERN = re.compile(
    r"^cosmasossynthacrrkpt0e\.azurecr\.io/cosmas-os@sha256:([0-9a-f]{64})$"
)

AUTH_FIX_REQUIREMENT = (
    "the image must be built from a commit that contains #443's auth fix"
)


class PublishedImageValidationError(ValueError):
    """Raised when api_image / worker_image fail published-synth allowlist checks."""


def digest_from_image(image: str | None) -> str | None:
    if image is None:
        return None
    match = IMAGE_REF_PATTERN.fullmatch(image)
    return None if match is None else match.group(1)


def validate_published_images(
    api_image: str | None,
    worker_image: str | None,
    *,
    approved_digests: frozenset[str] | None = None,
) -> None:
    """Refuse missing images and digests that are not on the approved allowlist.

    ``approved_digests`` is for test fixtures only; production callers must leave
    it unset so the empty module allowlist is used.
    """
    allowlist = APPROVED_COSMAS_OS_IMAGE_DIGESTS if approved_digests is None else approved_digests
    if api_image is None or worker_image is None:
        raise PublishedImageValidationError(
            "api_image and worker_image are required; "
            f"{AUTH_FIX_REQUIREMENT}"
        )
    api_digest = digest_from_image(api_image)
    worker_digest = digest_from_image(worker_image)
    if api_digest is None or worker_digest is None:
        raise PublishedImageValidationError(
            "api_image and worker_image must be digest-pinned cosmas-os images "
            f"in the dedicated synth ACR; {AUTH_FIX_REQUIREMENT}"
        )
    for name, digest in (("api_image", api_digest), ("worker_image", worker_digest)):
        if digest not in allowlist:
            raise PublishedImageValidationError(
                f"{name} digest {digest} is not on the approved allowlist; "
                f"{AUTH_FIX_REQUIREMENT}"
            )
