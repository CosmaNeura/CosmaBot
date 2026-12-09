"""Published synth api_image / worker_image must be on the approved digest allowlist."""

from __future__ import annotations

import importlib.util
import re
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
_SCRIPT = REPO / "infra" / "approved_image_digests.py"
_SPEC = importlib.util.spec_from_file_location("cosmas_approved_image_digests", _SCRIPT)
assert _SPEC is not None and _SPEC.loader is not None
digests = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = digests
_SPEC.loader.exec_module(digests)

ACR = "cosmasossynthacrrkpt0e.azurecr.io/cosmas-os"
LEGACY = digests.REJECTED_PRE_AUTH_FIX_DIGEST
# Fixtures only — never a real default or tfvars value.
PLACEHOLDER_DIGEST = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
OTHER_DIGEST = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
AUTH_FIX = digests.AUTH_FIX_REQUIREMENT


def _ref(digest: str) -> str:
    return f"{ACR}@sha256:{digest}"


def _variable_block(source: str, name: str) -> str:
    marker = f'variable "{name}"'
    start = source.find(marker)
    assert start >= 0, f"missing {marker}"
    brace = source.find("{", start)
    assert brace >= 0
    depth = 0
    for index, char in enumerate(source[brace:], start=brace):
        if char == "{":
            depth += 1
        elif char == "}":
            depth -= 1
            if depth == 0:
                return source[brace : index + 1]
    raise AssertionError(f"unclosed variable block for {name}")


def test_module_allowlist_is_empty_and_rejects_legacy_digest() -> None:
    assert digests.APPROVED_COSMAS_OS_IMAGE_DIGESTS == frozenset()
    assert LEGACY not in digests.APPROVED_COSMAS_OS_IMAGE_DIGESTS
    assert LEGACY == "af48b5b22b15d64f5592405a7ac041237224fb7a1ed05b8041e0b60f5a5ca6be"


@pytest.mark.parametrize(
    ("api_image", "worker_image"),
    [
        (None, None),
        (None, _ref(PLACEHOLDER_DIGEST)),
        (_ref(PLACEHOLDER_DIGEST), None),
        ("", _ref(PLACEHOLDER_DIGEST)),
        (_ref(PLACEHOLDER_DIGEST), ""),
    ],
)
def test_validation_fails_when_images_are_missing(
    api_image: str | None, worker_image: str | None
) -> None:
    with pytest.raises(digests.PublishedImageValidationError, match=re.escape(AUTH_FIX)):
        digests.validate_published_images(api_image, worker_image)


@pytest.mark.parametrize(
    ("api_image", "worker_image"),
    [
        (_ref(LEGACY), _ref(PLACEHOLDER_DIGEST)),
        (_ref(PLACEHOLDER_DIGEST), _ref(LEGACY)),
        (_ref(LEGACY), _ref(LEGACY)),
    ],
)
def test_validation_fails_when_either_image_is_pre_auth_fix_digest(
    api_image: str, worker_image: str
) -> None:
    # Even if a fixture temporarily allowlists a placeholder, the legacy digest
    # stays off the production allowlist and must still fail when used alone.
    with pytest.raises(digests.PublishedImageValidationError, match=re.escape(AUTH_FIX)):
        digests.validate_published_images(api_image, worker_image)
    with pytest.raises(digests.PublishedImageValidationError, match=re.escape(AUTH_FIX)):
        digests.validate_published_images(
            api_image,
            worker_image,
            approved_digests=frozenset({PLACEHOLDER_DIGEST}),
        )


@pytest.mark.parametrize(
    ("api_image", "worker_image"),
    [
        (_ref(OTHER_DIGEST), _ref(PLACEHOLDER_DIGEST)),
        (_ref(PLACEHOLDER_DIGEST), _ref(OTHER_DIGEST)),
        (_ref(OTHER_DIGEST), _ref(OTHER_DIGEST)),
    ],
)
def test_validation_fails_when_either_image_is_not_on_allowlist(
    api_image: str, worker_image: str
) -> None:
    with pytest.raises(digests.PublishedImageValidationError, match=re.escape(AUTH_FIX)):
        digests.validate_published_images(api_image, worker_image)
    # Fixture allowlist proves membership is required for BOTH images.
    with pytest.raises(digests.PublishedImageValidationError, match=re.escape(AUTH_FIX)):
        digests.validate_published_images(
            api_image,
            worker_image,
            approved_digests=frozenset({PLACEHOLDER_DIGEST}),
        )


def test_validation_accepts_both_images_only_when_on_fixture_allowlist() -> None:
    approved = frozenset({PLACEHOLDER_DIGEST})
    digests.validate_published_images(
        _ref(PLACEHOLDER_DIGEST),
        _ref(PLACEHOLDER_DIGEST),
        approved_digests=approved,
    )
    with pytest.raises(digests.PublishedImageValidationError, match=re.escape(AUTH_FIX)):
        digests.validate_published_images(
            _ref(PLACEHOLDER_DIGEST),
            _ref(PLACEHOLDER_DIGEST),
        )


def test_terraform_has_no_image_defaults_and_empty_allowlist() -> None:
    variables = (REPO / "infra" / "variables.tf").read_text()
    locals_tf = (REPO / "infra" / "locals.tf").read_text()
    containers = (REPO / "infra" / "container_apps.tf").read_text()
    example = (REPO / "infra" / "terraform.tfvars.example").read_text()
    python_source = _SCRIPT.read_text()

    for name in ("api_image", "worker_image"):
        block = _variable_block(variables, name)
        assert re.search(r"^\s*default\s*=", block, re.M) is None
        assert LEGACY not in block
        assert AUTH_FIX in block

    assert "approved_cosmas_os_image_digests = toset([])" in locals_tf
    assert LEGACY not in locals_tf
    assert 'APPROVED_COSMAS_OS_IMAGE_DIGESTS: frozenset[str] = frozenset()' in python_source
    assert LEGACY in python_source  # rejected constant only
    assert f'"{LEGACY}"' not in python_source.split("REJECTED_PRE_AUTH_FIX_DIGEST", 1)[0]

    assert LEGACY not in example
    assert re.search(r"^\s*api_image\s*=", example, re.M) is None
    assert re.search(r"^\s*worker_image\s*=", example, re.M) is None
    assert re.search(r"^\s*#\s*api_image\s*=", example, re.M) is not None
    assert re.search(r"^\s*#\s*worker_image\s*=", example, re.M) is not None

    assert containers.count(
        "contains(local.approved_cosmas_os_image_digests, local.api_image_digest)"
    ) >= 1
    assert containers.count(
        "contains(local.approved_cosmas_os_image_digests, local.worker_image_digest)"
    ) >= 1
    assert containers.count(AUTH_FIX) >= 2
