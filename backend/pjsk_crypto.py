"""Cryptographic & msgpack helpers for PJSK JP API / manifest / local-server snapshots.

Uses `cryptography` (already present in the local Python 3 environment) so the
backend needs zero external crypto packages beyond standard workspace deps.
"""
from __future__ import annotations

import msgpack
from cryptography.hazmat.primitives import padding as sym_padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

JP_AES_KEY = b"g2fcC0ZczN9MTJ61"
JP_AES_IV = b"msx3IV0i9XE5uYZ1"


def decrypt_aes_cbc(data: bytes, key: bytes = JP_AES_KEY, iv: bytes = JP_AES_IV) -> bytes:
    if not data:
        return b""
    cipher = Cipher(algorithms.AES(key), modes.CBC(iv))
    decryptor = cipher.decryptor()
    padded = decryptor.update(data) + decryptor.finalize()
    unpadder = sym_padding.PKCS7(128).unpadder()
    return unpadder.update(padded) + unpadder.finalize()


def encrypt_aes_cbc(data: bytes, key: bytes = JP_AES_KEY, iv: bytes = JP_AES_IV) -> bytes:
    padder = sym_padding.PKCS7(128).padder()
    padded = padder.update(data) + padder.finalize()
    cipher = Cipher(algorithms.AES(key), modes.CBC(iv))
    encryptor = cipher.encryptor()
    return encryptor.update(padded) + encryptor.finalize()


def decode_packed(data: bytes, key: bytes = JP_AES_KEY, iv: bytes = JP_AES_IV):
    if not data:
        return None
    plain = decrypt_aes_cbc(data, key=key, iv=iv)
    return msgpack.unpackb(plain, raw=False) if plain else None


def encode_packed(value, key: bytes = JP_AES_KEY, iv: bytes = JP_AES_IV) -> bytes:
    raw = msgpack.packb(value, use_single_float=True, use_bin_type=True)
    return encrypt_aes_cbc(raw, key=key, iv=iv)


def deobfuscate_bundle(raw: bytes) -> bytes:
    """Strip PJSK's 4-byte 0x10000000 header and XOR first 128 bytes where (i % 8) < 5."""
    if len(raw) >= 4 and raw[:4] == b"\x10\x00\x00\x00":
        body = bytearray(raw[4:])
        limit = min(128, len(body))
        for i in range(limit):
            if (i % 8) < 5:
                body[i] ^= 0xFF
        return bytes(body)
    return raw
