"""Visit audio key wrap must not be RSA-OAEP alone.

The capture contract has to accept a hybrid ML-KEM-1024 + RSA-OAEP-256
encryption key and a bind payload that carries both the RSA wrap and the
ML-KEM-1024 ciphertext. A classical RSA-OAEP-256 key, or a bind payload that
only has the RSA wrap, is rejected.

These tests fail until that contract is what the models enforce.
"""

from __future__ import annotations

import base64

import pytest
from pydantic import ValidationError

from cosmas_os.ports.capture_protocol import OPERATION_ADAPTER, EncryptionKey, KeyPayload

ML_KEM_CIPHERTEXT_BYTES = 1568
ML_KEM_CIPHERTEXT = base64.urlsafe_b64encode(b"\x01" * ML_KEM_CIPHERTEXT_BYTES).decode().rstrip("=")
ML_KEM_PUBLIC = base64.urlsafe_b64encode(b"\x02" * ML_KEM_CIPHERTEXT_BYTES).decode().rstrip("=")
RSA_MODULUS = "A" * 512
RSA_WRAPPED = "B" * 512


def _rsa_jwk() -> dict[str, object]:
    return {
        "kty": "RSA",
        "n": RSA_MODULUS,
        "e": "AQAB",
        "alg": "RSA-OAEP-256",
        "ext": True,
        "key_ops": ["wrapKey"],
    }


def _ml_kem_jwk() -> dict[str, object]:
    return {
        "kty": "AKP",
        "alg": "ML-KEM-1024",
        "ext": True,
        "key_ops": ["encapsulateBits"],
        "pub": ML_KEM_PUBLIC,
    }


def test_ml_kem_ciphertext_encoding_matches_the_parameter_set():
    assert len(ML_KEM_CIPHERTEXT) == 2091
    assert len(ML_KEM_PUBLIC) == 2091


def test_encryption_key_rejects_rsa_oaep_alone():
    with pytest.raises(ValidationError):
        EncryptionKey.model_validate({
            "key_version": "synthetic-pq-v1",
            "algorithm": "RSA-OAEP-256",
            "public_jwk": _rsa_jwk(),
        })


def test_encryption_key_accepts_ml_kem_1024_rsa_hybrid():
    key = EncryptionKey.model_validate({
        "key_version": "synthetic-pq-v1",
        "algorithm": "ML-KEM-1024-RSA-OAEP-256",
        "public_jwk": _rsa_jwk(),
        "ml_kem_public_jwk": _ml_kem_jwk(),
    })
    assert key.algorithm == "ML-KEM-1024-RSA-OAEP-256"
    assert key.ml_kem_public_jwk.alg == "ML-KEM-1024"
    assert key.ml_kem_public_jwk.pub == ML_KEM_PUBLIC


def test_bind_payload_rejects_rsa_wrap_without_ml_kem_ciphertext():
    with pytest.raises(ValidationError):
        KeyPayload.model_validate({
            "key_version": "synthetic-pq-v1",
            "wrapped_dek": RSA_WRAPPED,
        })
    with pytest.raises(ValidationError):
        OPERATION_ADAPTER.validate_python({
            "kind": "bind_key",
            "payload": {"key_version": "synthetic-pq-v1", "wrapped_dek": RSA_WRAPPED},
        })


def test_bind_payload_requires_ml_kem_1024_ciphertext_with_the_rsa_wrap():
    payload = KeyPayload.model_validate({
        "key_version": "synthetic-pq-v1",
        "wrapped_dek": RSA_WRAPPED,
        "ml_kem_ciphertext": ML_KEM_CIPHERTEXT,
    })
    assert payload.ml_kem_ciphertext == ML_KEM_CIPHERTEXT
    operation = OPERATION_ADAPTER.validate_python({
        "kind": "bind_key",
        "payload": {
            "key_version": "synthetic-pq-v1",
            "wrapped_dek": RSA_WRAPPED,
            "ml_kem_ciphertext": ML_KEM_CIPHERTEXT,
        },
    })
    assert operation.kind == "bind_key"
    assert operation.payload.ml_kem_ciphertext == ML_KEM_CIPHERTEXT
