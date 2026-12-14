import hashlib
import json
import math

from cosmas_os.domain.hashing import canonical_json, payload_hash


def test_keys_sorted_at_every_nesting_level():
    payload = {"b": 1, "a": {"d": 2, "c": 3}}
    assert canonical_json(payload) == '{"a":{"c":3,"d":2},"b":1}'


def test_separators_are_compact_for_dicts_and_lists():
    assert canonical_json({"items": [1, 2]}) == '{"items":[1,2]}'
    assert canonical_json([1, 2]) == "[1,2]"


def test_non_ascii_text_is_escaped():
    assert canonical_json({"name": "café"}) == '{"name":"caf\\u00e9"}'


def test_list_payload_keeps_order():
    assert canonical_json([3, 1, 2]) == "[3,1,2]"


def test_insertion_order_does_not_change_output():
    first_payload = {"b": 1, "a": 2}
    second_payload = {"a": 2, "b": 1}
    assert canonical_json(first_payload) == canonical_json(second_payload)
    assert payload_hash(first_payload) == payload_hash(second_payload)


def test_payload_hash_matches_sha256_of_canonical_json():
    payload = {"name": "Sample", "value": 42}
    expected = hashlib.sha256(canonical_json(payload).encode("utf-8")).hexdigest()
    digest = payload_hash(payload)
    assert digest == expected
    assert len(digest) == 64
    assert all(char in "0123456789abcdef" for char in digest)


def test_payload_hash_golden_digest():
    assert (
        payload_hash({"name": "Sample", "value": 42})
        == "909d1bed4ce56fc18c8ceed2e03e1bc9e18b609660cabb03ef6e299f70795b40"
    )


def test_payload_hash_of_nan_payload_is_pinned_known_issue_422():
    assert (
        payload_hash({"value": float("nan")})
        == "159f99e03ec6dfb7edcad87bac613ac97a235493ad8b79b33cfa4002fb4477f8"
    )


def test_nan_is_emitted_as_bare_token_known_issue_422():
    # Python's json parser accepts NaN even though it is not valid JSON (issue #422).
    text = canonical_json({"value": float("nan")})
    assert text == '{"value":NaN}'
    assert math.isnan(json.loads(text)["value"])


def test_infinity_is_emitted_as_bare_token_known_issue_422():
    # Known issue #422: Infinity is emitted as a bare token, not valid JSON.
    assert canonical_json({"value": float("inf")}) == '{"value":Infinity}'


def test_negative_infinity_is_emitted_as_bare_token_known_issue_422():
    assert canonical_json({"value": float("-inf")}) == '{"value":-Infinity}'
