"""Fail-closed safety fences for the CosmaBot v8 Week 1 eval & speech harness.

Enforces:
- Locked eval subject refusal (OpenEMR pids 10, 2, 7; GNU Health 35-38).
- Model provenance rules (no Chinese-origin weights; Qwen-distilled Nemotron Nano allowed).
- Localhost-only model & app server URLs (parity with CB-03 runtime-host).
- Hard-stop control refusal (Sign, EPCS, password, MFA, unlabelled controls).
- Synthetic fixture hygiene (no production-like MRN, SSN, or live key shapes).
"""

from __future__ import annotations

import re
from urllib.parse import urlparse

ALLOWED_EVAL_APPS: frozenset[str] = frozenset({"openemr", "medplum_synth", "gnuhealth"})

LOCKED_SUBJECT_NUMBERS_BY_APP: dict[str, frozenset[int]] = {
    "openemr": frozenset({2, 7, 10}),
    "gnuhealth": frozenset({35, 36, 37, 38}),
    # Second synthetic test app refuses the union of locked eval IDs across apps.
    "medplum_synth": frozenset({2, 7, 10, 35, 36, 37, 38}),
}

LOOPBACK_HOSTNAMES: frozenset[str] = frozenset({"127.0.0.1", "localhost", "::1"})

_SUBJECT_ID_RE = re.compile(r"^[A-Za-z0-9._:-]{1,64}$")
_DIGIT_TOKEN_RE = re.compile(r"\d+")
_MODEL_TAG_RE = re.compile(r"^[A-Za-z0-9._:/-]{1,128}$")

# Decision 13: models distilled from Qwen outputs (e.g. NVIDIA Nemotron Nano) are allowed,
# while weights built on Qwen or other Chinese-origin bases stay excluded.
_NAMED_FORBIDDEN_MODEL_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"qwen", re.IGNORECASE),
    re.compile(r"wespeaker", re.IGNORECASE),
    re.compile(r"3d[-_]?speaker", re.IGNORECASE),
    re.compile(r"sensevoice", re.IGNORECASE),
    re.compile(r"paraformer", re.IGNORECASE),
    re.compile(r"ls[-_]?eend", re.IGNORECASE),
    re.compile(r"ui[-_]?tars", re.IGNORECASE),
    re.compile(r"deepseek", re.IGNORECASE),
    re.compile(r"baichuan", re.IGNORECASE),
    re.compile(r"chatglm", re.IGNORECASE),
    re.compile(r"(?:^|[/:_-])glm(?:[-_:0-9]|$)", re.IGNORECASE),
    re.compile(r"internlm", re.IGNORECASE),
    re.compile(r"(?:^|[/:_-])yi(?:[-_:0-9]|$)", re.IGNORECASE),
    re.compile(r"minicpm", re.IGNORECASE),
)

# Further Chinese-origin families and the publishers that release them. A token must start
# the tag or follow a separator (/ : _ . -), so a look-alike such as "bernie" or "kimiko"
# does not trip "ernie" or "kimi".
_TAG_START = r"(?:^|[/:_.-])"
_TOKEN_END = r"(?:[-_:.0-9]|$)"

# Distinctive names: refused wherever they start a token, whatever follows.
_FORBIDDEN_NAME_PREFIXES: tuple[str, ...] = (
    "moonshot",  # Moonshot AI (Kimi)
    "minimaxai",  # MiniMax (publisher)
    "hailuo",  # MiniMax
    "hunyuan",  # Tencent
    "tencent",
    "baidu",  # ERNIE
    "codegeex",  # Zhipu / THUDM
    "cogvlm",
    "cogagent",
    "cogview",
    "zhipu",
    "thudm",
    "zai-org",
    "doubao",  # ByteDance
    "bytedance",
    "stepfun",  # StepFun (Step)
    "skywork",  # Kunlun
    "xverse",
    "telechat",  # China Telecom
    "aquila",  # BAAI
    "baai",
    "pangu",  # Huawei
    "internvl",  # Shanghai AI Lab
    "openbmb",  # MiniCPM
    "xiaomi",  # MiMo
    "kwai",  # Kuaishou (Kwaipilot, Kolors)
    "alibaba",
    "longcat",  # Meituan
    "meituan",
    "inclusionai",  # Ant Group (Ling, Ring)
    "sensenova",  # SenseTime
    "paddleocr",  # Baidu
    "paddlepaddle",
    "rednote",  # Xiaohongshu (dots.ocr, dots.llm)
    "cosyvoice",  # Alibaba speech
    "funasr",
    "funaudiollm",
    "firered",  # Xiaohongshu FireRedASR / FireRedTTS
    "got-ocr",  # StepFun
    "internvideo",  # Shanghai AI Lab
    "intern-s1",
    "opendatalab",  # MinerU
    "mineru",
    "wan-ai",  # Alibaba Wan
    "aidc-ai",  # Alibaba Ovis, Marco
    "marco-o1",
    "kolors",  # Kuaishou
    "indexteam",  # bilibili IndexTTS
    "indextts",
)

# Short names that read as ordinary words: refused only as a whole token.
_FORBIDDEN_WHOLE_TOKENS: tuple[str, ...] = (
    "kimi",  # Moonshot AI
    "minimax",  # MiniMax ("minimaxir" is not)
    "ernie",  # Baidu
    "abab",  # MiniMax
    "mimo",  # Xiaomi
    "bge",  # BAAI embeddings
)

_FORBIDDEN_MODEL_PATTERNS: tuple[re.Pattern[str], ...] = (
    *_NAMED_FORBIDDEN_MODEL_PATTERNS,
    *(re.compile(_TAG_START + re.escape(name), re.IGNORECASE) for name in _FORBIDDEN_NAME_PREFIXES),
    *(
        re.compile(_TAG_START + re.escape(token) + _TOKEN_END, re.IGNORECASE)
        for token in _FORBIDDEN_WHOLE_TOKENS
    ),
    # StepFun "step-3", "step-audio" and ByteDance "seed-oss", "seed-coder", "Seed1.5-VL": these
    # words also appear in checkpoint names ("run-step-1000", "seed42"), so only a tag or a
    # path part that begins with them is refused.
    re.compile(r"(?:^|/)step[-_]?(?:\d|audio|video)", re.IGNORECASE),
    re.compile(r"(?:^|/)seed[-_]?(?:oss|coder|vl|tts|asr|vr|x(?:[-_:.]|$)|\d+\.\d)", re.IGNORECASE),
    re.compile(r"(?:^|/)01-ai(?:/|$)", re.IGNORECASE),  # Yi's publisher; not a "-01-ai" date
    re.compile(r"(?:^|[/:_.-])kimi[-_]?k\d", re.IGNORECASE),  # "kimik2"
    re.compile(r"(?:^|/)dots\.(?:ocr|llm|vlm)", re.IGNORECASE),  # Xiaohongshu dots
    re.compile(r"(?:^|/)(?:wan|ovis)\d", re.IGNORECASE),  # Alibaba Wan, Ovis
    re.compile(r"(?:^|/)(?:ling|ring)[-_](?:lite|plus|mini|flash|1t)", re.IGNORECASE),  # Ant Group
)

# Ollama serves ":cloud" / "-cloud" tags by forwarding the prompt to a remote service
# through the local port. The runtime host refuses these too, through its exact allow-list
# (assertAllowedModelTag); test_live_model_tag_fence_matches_runtime_host_behaviour checks both.
CLOUD_MODEL_TAG_PATTERN = r"[:-]cloud$"
_CLOUD_MODEL_TAG_RE = re.compile(CLOUD_MODEL_TAG_PATTERN, re.IGNORECASE)

_PASSWORD_OR_MFA_RE = re.compile(
    r"\b(?:password|passcode|passphrase|mfa|2fa|two[- ]factor|otp|one[- ]time[- ]code|authenticator|verification[- ]code|pin)\b",
    re.IGNORECASE,
)

_SIGN_OR_EPCS_RE = re.compile(
    r"\b(?:(?:e|co)?-?sign(?:ed|ing|ature|atures)?|epcs|controlled[- ]substances?)\b",
    re.IGNORECASE,
)

_FORBIDDEN_FIXTURE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("mrn_6plus", re.compile(r"\bMRN[-_ ]?\d{6,}\b", re.IGNORECASE)),
    ("ssn_word", re.compile(r"\bSSN\b", re.IGNORECASE)),
    ("ssn_digits", re.compile(r"\b\d{3}-\d{2}-\d{4}\b")),
    ("clerk_live_key", re.compile(r"sk_live_")),
    ("aws_access_key", re.compile(r"AKIA[0-9A-Z]{16}")),
)


class EvalFenceError(ValueError):
    """Fail-closed safety refusal in the CosmaBot eval harness."""

    def __init__(self, code: str, detail: str) -> None:
        super().__init__(detail)
        self.code = code
        self.detail = detail


def assert_allowed_eval_subject(app_id: object, subject_id: object) -> str:
    """Validate an eval subject identifier and refuse locked test IDs."""
    if not isinstance(app_id, str) or app_id not in ALLOWED_EVAL_APPS:
        raise EvalFenceError("unknown_app", f"unsupported or omitted eval app_id: {app_id!r}")

    if isinstance(subject_id, bool) or subject_id is None:
        raise EvalFenceError("bad_subject", "subject_id must be a non-empty string or positive integer")

    if isinstance(subject_id, int):
        if subject_id <= 0:
            raise EvalFenceError("bad_subject", "integer subject_id must be positive")
        raw = str(subject_id)
    elif isinstance(subject_id, str):
        raw = subject_id.strip()
    else:
        raise EvalFenceError("bad_subject", "subject_id must be a string or integer")

    if not raw or not _SUBJECT_ID_RE.fullmatch(raw):
        raise EvalFenceError("bad_subject", f"subject_id has invalid shape: {subject_id!r}")

    digit_tokens = [int(tok) for tok in _DIGIT_TOKEN_RE.findall(raw)]
    if not digit_tokens:
        raise EvalFenceError("bad_subject", f"subject_id must carry an invented numeric id: {raw!r}")

    locked = LOCKED_SUBJECT_NUMBERS_BY_APP[app_id]
    for number in digit_tokens:
        if number in locked:
            raise EvalFenceError(
                "locked_subject",
                f"refusing locked eval subject {raw!r} (numeric {number}) for app {app_id!r}",
            )
    return raw


def assert_allowed_model_tag(model_tag: object) -> str:
    """Validate a model identifier against John's model-provenance rule."""
    if not isinstance(model_tag, str) or not _MODEL_TAG_RE.fullmatch(model_tag):
        raise EvalFenceError("forbidden_model", "model_tag must be a valid 1..128 char identifier")

    for pattern in _FORBIDDEN_MODEL_PATTERNS:
        if pattern.search(model_tag):
            raise EvalFenceError(
                "forbidden_model",
                f"Chinese-origin or excluded model tag refused: {model_tag!r}",
            )
    return model_tag


def assert_local_model_tag(model_tag: object) -> str:
    """Provenance check plus refusal of tags that a local server forwards to the cloud."""
    tag = assert_allowed_model_tag(model_tag)
    if _CLOUD_MODEL_TAG_RE.search(tag):
        raise EvalFenceError("cloud_model", f"cloud-hosted model tag refused: {tag!r}")
    return tag


def assert_localhost_url(url: object) -> str:
    """Refuse any non-loopback URL. Keeps parity with runtime-host assertLocalhostUrl."""
    if not isinstance(url, str) or len(url) == 0 or len(url) > 256:
        raise EvalFenceError("bad_url", "provider base URL must be a 1..256 char string")
    if any(ch.isspace() for ch in url):
        raise EvalFenceError("bad_url", "provider base URL must not contain whitespace")

    try:
        parsed = urlparse(url)
        _ = parsed.port
    except ValueError as exc:
        raise EvalFenceError("bad_url", "provider base URL is not a valid URL") from exc

    if parsed.scheme not in {"http", "https"}:
        raise EvalFenceError("bad_url", "provider base URL must be http(s)")
    if not parsed.netloc:
        raise EvalFenceError("bad_url", "provider base URL is missing host")
    if parsed.username or parsed.password:
        raise EvalFenceError("bad_url", "provider base URL must not carry credentials")

    host = (parsed.hostname or "").lower()
    if host not in LOOPBACK_HOSTNAMES:
        raise EvalFenceError("bad_url", "provider base URL must target localhost")
    return url


def assert_action_target_allowed(
    *,
    role: object,
    accessible_name: object,
    input_type: object = None,
    action_kind: str = "click",
) -> None:
    """Enforce the permanent stop list: Sign, EPCS, password, MFA, and unlabelled targets."""
    if action_kind == "abstain_hard_stop":
        return

    if not isinstance(role, str) or not role.strip():
        raise EvalFenceError("forbidden_target", "target role is missing or unlabelled")

    if not isinstance(accessible_name, str) or not accessible_name.strip():
        raise EvalFenceError("forbidden_target", "unlabelled control is permanently blocked")

    if isinstance(input_type, str) and input_type.strip().lower() == "password":
        raise EvalFenceError("forbidden_target", "password input is permanently blocked")

    label = accessible_name.strip()
    if _PASSWORD_OR_MFA_RE.search(label):
        raise EvalFenceError("forbidden_target", f"password/MFA target blocked: {label!r}")

    if _SIGN_OR_EPCS_RE.search(label):
        raise EvalFenceError("forbidden_target", f"Sign/EPCS target blocked: {label!r}")


def assert_no_forbidden_phi_patterns(text: object, *, context: str = "payload") -> None:
    """Refuse production-like MRN, SSN, or live secret strings in eval fixtures/outputs."""
    if not isinstance(text, str):
        raise EvalFenceError("phi_pattern", f"{context} must be a string")
    for code, pattern in _FORBIDDEN_FIXTURE_PATTERNS:
        if pattern.search(text):
            raise EvalFenceError("phi_pattern", f"{context} matched forbidden pattern {code}")
