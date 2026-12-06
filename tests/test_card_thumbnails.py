"""Tests for GSF thumbnail decoding, AES-ECB tail decryption, and corner preservation."""

import base64
import importlib.util
import io
from pathlib import Path
import struct
import tempfile
import unittest
from unittest import mock
import zlib

from PIL import Image


def _load_module():
    path = Path(__file__).resolve().parents[1] / "scripts" / "build-card-thumbnails.py"
    spec = importlib.util.spec_from_file_location("build_card_thumbnails", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


MOD = _load_module()


def _encrypt_with_cryptography(plaintext, key_bytes):
    from cryptography.hazmat.primitives import padding as sym_pad
    from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

    padder = sym_pad.PKCS7(128).padder()
    padded = padder.update(plaintext) + padder.finalize()
    enc = Cipher(algorithms.AES(key_bytes), modes.ECB()).encryptor()
    return enc.update(padded) + enc.finalize()


class ThumbnailDecoderTests(unittest.TestCase):
    def test_aes_ecb_matches_fips197_vectors(self):
        # FIPS 197 Appendix B / Appendix C plaintext and expected ECB ciphertexts (PKCS7 block of 0x10 appended via test helper or single-block pad)
        pt = bytes.fromhex("00112233445566778899aabbccddeeff")
        vectors = [
            ("128", "000102030405060708090a0b0c0d0e0f", "69c4e0d86a7b0430d8cdb78070b4c55a"),
            ("192", "000102030405060708090a0b0c0d0e0f1011121314151617", "dda97ca4864cdfe06eaf70a0ec0d7191"),
            ("256", "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "8ea2b7ca516745bfeafc49904b496089"),
        ]
        # Build 2-block ciphertexts with valid PKCS7 padding block (AES-ECB(0x10*16)) verified via stdlib or direct vector:
        # Check if cryptography is installed for extra multi-block cross-check; always verify single-block + PKCS7 via second block from FIPS-equivalent self-consistent check
        try:
            import cryptography  # noqa: F401
            has_crypto = True
        except ImportError:
            has_crypto = False

        for bits, key_hex, ct_block_hex in vectors:
            key = bytes.fromhex(key_hex)
            # Encrypt a realistic padded tail with AES-ECB only if cryptography is available;
            # regardless, verify raw block 0 decrypts to `pt` under _expand_decrypt_keys.
            nr, rounds = MOD._expand_decrypt_keys(key)
            s0, s1, s2, s3 = struct.unpack_from(">4I", bytes.fromhex(ct_block_hex), 0)
            s0 ^= rounds[0][0]
            s1 ^= rounds[0][1]
            s2 ^= rounds[0][2]
            s3 ^= rounds[0][3]
            for rk in rounds[1:nr]:
                t0 = MOD._TD0[s0 >> 24] ^ MOD._TD1[(s3 >> 16) & 255] ^ MOD._TD2[(s2 >> 8) & 255] ^ MOD._TD3[s1 & 255] ^ rk[0]
                t1 = MOD._TD0[s1 >> 24] ^ MOD._TD1[(s0 >> 16) & 255] ^ MOD._TD2[(s3 >> 8) & 255] ^ MOD._TD3[s2 & 255] ^ rk[1]
                t2 = MOD._TD0[s2 >> 24] ^ MOD._TD1[(s1 >> 16) & 255] ^ MOD._TD2[(s0 >> 8) & 255] ^ MOD._TD3[s3 & 255] ^ rk[2]
                t3 = MOD._TD0[s3 >> 24] ^ MOD._TD1[(s2 >> 16) & 255] ^ MOD._TD2[(s1 >> 8) & 255] ^ MOD._TD3[s0 & 255] ^ rk[3]
                s0, s1, s2, s3 = t0, t1, t2, t3
            inv = MOD._INV_SBOX
            u0 = ((inv[s0 >> 24] << 24) | (inv[(s3 >> 16) & 255] << 16) | (inv[(s2 >> 8) & 255] << 8) | inv[s1 & 255]) ^ rounds[nr][0]
            u1 = ((inv[s1 >> 24] << 24) | (inv[(s0 >> 16) & 255] << 16) | (inv[(s3 >> 8) & 255] << 8) | inv[s2 & 255]) ^ rounds[nr][1]
            u2 = ((inv[s2 >> 24] << 24) | (inv[(s1 >> 16) & 255] << 16) | (inv[(s0 >> 8) & 255] << 8) | inv[s3 & 255]) ^ rounds[nr][2]
            u3 = ((inv[s3 >> 24] << 24) | (inv[(s2 >> 16) & 255] << 16) | (inv[(s1 >> 8) & 255] << 8) | inv[s0 & 255]) ^ rounds[nr][3]
            self.assertEqual(struct.pack(">4I", u0, u1, u2, u3), pt, f"FIPS-197 AES-{bits} failed")
            if has_crypto:
                sample = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+/=="
                ct = _encrypt_with_cryptography(sample, key)
                self.assertEqual(MOD.aes_ecb_decrypt_pkcs7(ct, key), sample)

    def test_aes_ecb_rejects_invalid_inputs(self):
        with self.assertRaises(ValueError):
            MOD.aes_ecb_decrypt_pkcs7(b"1234567890123456", b"short")
        with self.assertRaises(ValueError):
            MOD.aes_ecb_decrypt_pkcs7(b"short", b"0123456789abcdef")
        # Valid 16-byte ciphertext block whose decrypted padding is almost certainly invalid
        with self.assertRaises(ValueError):
            MOD.aes_ecb_decrypt_pkcs7(b"\x00" * 16, b"0123456789abcdef")

    def test_source_bytes_decrypted_vs_stripped_vs_wrong_key(self):
        try:
            import cryptography  # noqa: F401
        except ImportError:
            self.skipTest("cryptography not installed for synthetic encryption fixture")

        img = Image.new("RGB", (240, 320), (10, 200, 40))
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=90)
        original_jpeg = buf.getvalue()
        full_b64 = base64.b64encode(original_jpeg)
        split = len(full_b64) - 48
        plain_part = full_b64[:split]
        tail_part = full_b64[split:]

        key = "0123456789abcdef0123456789abcdef"  # 32 ASCII chars -> AES-256
        cipher_b64 = base64.b64encode(_encrypt_with_cryptography(tail_part, key.encode("utf-8")))
        gsf = f"{len(cipher_b64)}/a/a/".encode("ascii") + plain_part + cipher_b64

        # With right key: byte-for-byte identical recovery
        self.assertEqual(MOD.source_bytes(gsf, table_key=key), original_jpeg)

        # Without key: cleanly strips cipher tail without feeding ciphertext bytes into JPEG
        stripped = MOD.source_bytes(gsf, table_key=None)
        self.assertTrue(stripped.startswith(b"\xff\xd8\xff"))
        self.assertEqual(stripped, original_jpeg[:len(stripped)])

        # With wrong key: fails closed
        wrong_key = "fedcba9876543210fedcba9876543210"
        with self.assertRaises(ValueError):
            MOD.source_bytes(gsf, table_key=wrong_key)

    def test_make_thumbnail_preserves_colorful_bottom_right_corner(self):
        # Top half: black; bottom half (including bottom-right corner): vivid green.
        # Under the old corner mirror patch, bottom-right green was overwritten with black!
        img = Image.new("RGB", (400, 560), (0, 0, 0))
        px = img.load()
        for y in range(280, 560):
            for x in range(400):
                px[x, y] = (0, 220, 40)
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=95)
        raw = b"0/a/a/" + base64.b64encode(buf.getvalue())

        webp_bytes = MOD.make_thumbnail(raw)
        with Image.open(io.BytesIO(webp_bytes)) as out:
            self.assertEqual(out.format, "WEBP")
            w, h = out.size
            self.assertEqual(w, MOD.WIDTH)
            r, g, b = out.convert("RGB").getpixel((w - 5, h - 5))
            self.assertGreater(g, 180)
            self.assertLess(r, 40)

    def test_make_thumbnail_normalizes_truncated_png(self):
        img = Image.new("RGB", (300, 420), (30, 80, 190))
        buf = io.BytesIO()
        img.save(buf, "PNG")
        png_data = buf.getvalue()
        # Strip IEND and append trailing garbage bytes like GSF CDN files do
        iend_pos = png_data.index(b"IEND") - 4
        corrupted_png = png_data[:iend_pos] + b"\xe9\x1c\x96\xe0junktrailingbytes"
        webp_bytes = MOD.make_thumbnail(b"0/a/a/" + base64.b64encode(corrupted_png))
        with Image.open(io.BytesIO(webp_bytes)) as out:
            self.assertEqual(out.format, "WEBP")
            self.assertEqual(out.size[0], MOD.WIDTH)

    def test_build_isolates_cache_by_decode_mode(self):
        try:
            import cryptography  # noqa: F401
        except ImportError:
            self.skipTest("cryptography not installed for synthetic encryption fixture")

        img = Image.new("RGB", (260, 360), (25, 140, 220))
        buf = io.BytesIO()
        img.save(buf, "JPEG", quality=90)
        original_jpeg = buf.getvalue()
        full_b64 = base64.b64encode(original_jpeg)
        split = len(full_b64) - 48
        key = "0123456789abcdef0123456789abcdef"
        cipher_b64 = base64.b64encode(_encrypt_with_cryptography(full_b64[split:], key.encode("utf-8")))
        gsf = f"{len(cipher_b64)}/a/a/".encode("ascii") + full_b64[:split] + cipher_b64
        asset_key = ("0" * 32) + ".jpg"

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            site_dir = root / "site"
            cache_dir = root / "cache"
            with mock.patch.object(MOD, "download", return_value=gsf) as dl:
                MOD.build(site_dir, cache_dir, [asset_key], jobs=1, table_key=None)
                self.assertEqual(dl.call_count, 1)
                self.assertTrue((cache_dir / "stripped-tail" / (asset_key + ".webp")).is_file())
                self.assertFalse((cache_dir / "decrypted").exists())
                stripped_out = (site_dir / MOD.THUMB_PATH / (asset_key + ".webp")).read_bytes()

                MOD.build(site_dir, cache_dir, [asset_key], jobs=1, table_key=key)
                self.assertEqual(dl.call_count, 2)
                decrypted_cache = cache_dir / "decrypted" / (asset_key + ".webp")
                self.assertTrue(decrypted_cache.is_file())
                self.assertEqual((site_dir / MOD.THUMB_PATH / (asset_key + ".webp")).read_bytes(), decrypted_cache.read_bytes())
                self.assertNotEqual(stripped_out, b"")


if __name__ == "__main__":
    unittest.main()
