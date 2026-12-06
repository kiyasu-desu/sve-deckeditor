"""Build versioned WebP card thumbnails for the static site."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPException
import io
import json
import os
from pathlib import Path
import re
import struct
import sys
import time
import zlib
from urllib.error import HTTPError, URLError
from urllib.request import urlopen

from PIL import Image, ImageFile


ROOT = Path(__file__).resolve().parents[1]
CDN = "https://betasystem.gsf.netease.com/"
ASSET_KEY = re.compile(r"[a-f0-9]{32}\.(?:jpg|png)")
THUMB_PATH = Path("data/card-thumbs/v2")
WIDTH = 256
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
PNG_END = b"\x00\x00\x00\x00IEND\xae\x42\x60\x82"
ImageFile.LOAD_TRUNCATED_IMAGES = True

_SBOX = (
    0x63, 0x7C, 0x77, 0x7B, 0xF2, 0x6B, 0x6F, 0xC5, 0x30, 0x01, 0x67, 0x2B, 0xFE, 0xD7, 0xAB, 0x76,
    0xCA, 0x82, 0xC9, 0x7D, 0xFA, 0x59, 0x47, 0xF0, 0xAD, 0xD4, 0xA2, 0xAF, 0x9C, 0xA4, 0x72, 0xC0,
    0xB7, 0xFD, 0x93, 0x26, 0x36, 0x3F, 0xF7, 0xCC, 0x34, 0xA5, 0xE5, 0xF1, 0x71, 0xD8, 0x31, 0x15,
    0x04, 0xC7, 0x23, 0xC3, 0x18, 0x96, 0x05, 0x9A, 0x07, 0x12, 0x80, 0xE2, 0xEB, 0x27, 0xB2, 0x75,
    0x09, 0x83, 0x2C, 0x1A, 0x1B, 0x6E, 0x5A, 0xA0, 0x52, 0x3B, 0xD6, 0xB3, 0x29, 0xE3, 0x2F, 0x84,
    0x53, 0xD1, 0x00, 0xED, 0x20, 0xFC, 0xB1, 0x5B, 0x6A, 0xCB, 0xBE, 0x39, 0x4A, 0x4C, 0x58, 0xCF,
    0xD0, 0xEF, 0xAA, 0xFB, 0x43, 0x4D, 0x33, 0x85, 0x45, 0xF9, 0x02, 0x7F, 0x50, 0x3C, 0x9F, 0xA8,
    0x51, 0xA3, 0x40, 0x8F, 0x92, 0x9D, 0x38, 0xF5, 0xBC, 0xB6, 0xDA, 0x21, 0x10, 0xFF, 0xF3, 0xD2,
    0xCD, 0x0C, 0x13, 0xEC, 0x5F, 0x97, 0x44, 0x17, 0xC4, 0xA7, 0x7E, 0x3D, 0x64, 0x5D, 0x19, 0x73,
    0x60, 0x81, 0x4F, 0xDC, 0x22, 0x2A, 0x90, 0x88, 0x46, 0xEE, 0xB8, 0x14, 0xDE, 0x5E, 0x0B, 0xDB,
    0xE0, 0x32, 0x3A, 0x0A, 0x49, 0x06, 0x24, 0x5C, 0xC2, 0xD3, 0xAC, 0x62, 0x91, 0x95, 0xE4, 0x79,
    0xE7, 0xC8, 0x37, 0x6D, 0x8D, 0xD5, 0x4E, 0xA9, 0x6C, 0x56, 0xF4, 0xEA, 0x65, 0x7A, 0xAE, 0x08,
    0xBA, 0x78, 0x25, 0x2E, 0x1C, 0xA6, 0xB4, 0xC6, 0xE8, 0xDD, 0x74, 0x1F, 0x4B, 0xBD, 0x8B, 0x8A,
    0x70, 0x3E, 0xB5, 0x66, 0x48, 0x03, 0xF6, 0x0E, 0x61, 0x35, 0x57, 0xB9, 0x86, 0xC1, 0x1D, 0x9E,
    0xE1, 0xF8, 0x98, 0x11, 0x69, 0xD9, 0x8E, 0x94, 0x9B, 0x1E, 0x87, 0xE9, 0xCE, 0x55, 0x28, 0xDF,
    0x8C, 0xA1, 0x89, 0x0D, 0xBF, 0xE6, 0x42, 0x68, 0x41, 0x99, 0x2D, 0x0F, 0xB0, 0x54, 0xBB, 0x16,
)
_INV_SBOX = [0] * 256
for _idx, _val in enumerate(_SBOX):
    _INV_SBOX[_val] = _idx
_INV_SBOX = tuple(_INV_SBOX)
_RCON = (0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40, 0x80, 0x1B, 0x36)


def _gmul(a, b):
    p = 0
    for _ in range(8):
        if b & 1:
            p ^= a
        a = ((a << 1) ^ 0x1B) & 0xFF if (a & 0x80) else (a << 1)
        b >>= 1
    return p


def _build_inv_tables():
    td0, td1, td2, td3 = [], [], [], []
    for x in range(256):
        s = _INV_SBOX[x]
        e, d, b, n = _gmul(s, 0x0E), _gmul(s, 0x0D), _gmul(s, 0x0B), _gmul(s, 0x09)
        td0.append((e << 24) | (n << 16) | (d << 8) | b)
        td1.append((b << 24) | (e << 16) | (n << 8) | d)
        td2.append((d << 24) | (b << 16) | (e << 8) | n)
        td3.append((n << 24) | (d << 16) | (b << 8) | e)
    return tuple(td0), tuple(td1), tuple(td2), tuple(td3)


_TD0, _TD1, _TD2, _TD3 = _build_inv_tables()


def _inv_mix_word(w):
    b0 = (w >> 24) & 0xFF
    b1 = (w >> 16) & 0xFF
    b2 = (w >> 8) & 0xFF
    b3 = w & 0xFF
    return (
        ((_gmul(b0, 0x0E) ^ _gmul(b1, 0x0B) ^ _gmul(b2, 0x0D) ^ _gmul(b3, 0x09)) << 24)
        | ((_gmul(b0, 0x09) ^ _gmul(b1, 0x0E) ^ _gmul(b2, 0x0B) ^ _gmul(b3, 0x0D)) << 16)
        | ((_gmul(b0, 0x0D) ^ _gmul(b1, 0x09) ^ _gmul(b2, 0x0E) ^ _gmul(b3, 0x0B)) << 8)
        | (_gmul(b0, 0x0B) ^ _gmul(b1, 0x0D) ^ _gmul(b2, 0x09) ^ _gmul(b3, 0x0E))
    )


def _expand_decrypt_keys(key_bytes):
    if len(key_bytes) not in (16, 24, 32):
        raise ValueError("AES key must be 16, 24, or 32 bytes")
    nk = len(key_bytes) // 4
    nr = nk + 6
    words = [int.from_bytes(key_bytes[4 * i:4 * i + 4], "big") for i in range(nk)]
    for i in range(nk, 4 * (nr + 1)):
        temp = words[i - 1]
        if i % nk == 0:
            temp = ((temp << 8) | (temp >> 24)) & 0xFFFFFFFF
            temp = (
                (_SBOX[(temp >> 24) & 0xFF] << 24)
                | (_SBOX[(temp >> 16) & 0xFF] << 16)
                | (_SBOX[(temp >> 8) & 0xFF] << 8)
                | _SBOX[temp & 0xFF]
            ) ^ (_RCON[i // nk - 1] << 24)
        elif nk > 6 and i % nk == 4:
            temp = (
                (_SBOX[(temp >> 24) & 0xFF] << 24)
                | (_SBOX[(temp >> 16) & 0xFF] << 16)
                | (_SBOX[(temp >> 8) & 0xFF] << 8)
                | _SBOX[temp & 0xFF]
            )
        words.append(words[i - nk] ^ temp)
    dec_rounds = [tuple(words[4 * nr:4 * (nr + 1)])]
    for r in range(nr - 1, 0, -1):
        dec_rounds.append(tuple(_inv_mix_word(words[4 * r + j]) for j in range(4)))
    dec_rounds.append(tuple(words[0:4]))
    return nr, tuple(dec_rounds)


def aes_ecb_decrypt_pkcs7(ciphertext, key_bytes, expanded=None):
    if not ciphertext or len(ciphertext) % 16 != 0:
        raise ValueError("AES-ECB ciphertext length must be a non-empty multiple of 16")
    nr, rounds = expanded if expanded is not None else _expand_decrypt_keys(key_bytes)
    td0, td1, td2, td3 = _TD0, _TD1, _TD2, _TD3
    inv = _INV_SBOX
    out = bytearray(len(ciphertext))
    first_key = rounds[0]
    last_key = rounds[nr]
    mid_rounds = rounds[1:nr]
    for off in range(0, len(ciphertext), 16):
        s0, s1, s2, s3 = struct.unpack_from(">4I", ciphertext, off)
        s0 ^= first_key[0]
        s1 ^= first_key[1]
        s2 ^= first_key[2]
        s3 ^= first_key[3]
        for rk in mid_rounds:
            t0 = td0[s0 >> 24] ^ td1[(s3 >> 16) & 255] ^ td2[(s2 >> 8) & 255] ^ td3[s1 & 255] ^ rk[0]
            t1 = td0[s1 >> 24] ^ td1[(s0 >> 16) & 255] ^ td2[(s3 >> 8) & 255] ^ td3[s2 & 255] ^ rk[1]
            t2 = td0[s2 >> 24] ^ td1[(s1 >> 16) & 255] ^ td2[(s0 >> 8) & 255] ^ td3[s3 & 255] ^ rk[2]
            t3 = td0[s3 >> 24] ^ td1[(s2 >> 16) & 255] ^ td2[(s1 >> 8) & 255] ^ td3[s0 & 255] ^ rk[3]
            s0, s1, s2, s3 = t0, t1, t2, t3
        u0 = (
            (inv[s0 >> 24] << 24) | (inv[(s3 >> 16) & 255] << 16)
            | (inv[(s2 >> 8) & 255] << 8) | inv[s1 & 255]
        ) ^ last_key[0]
        u1 = (
            (inv[s1 >> 24] << 24) | (inv[(s0 >> 16) & 255] << 16)
            | (inv[(s3 >> 8) & 255] << 8) | inv[s2 & 255]
        ) ^ last_key[1]
        u2 = (
            (inv[s2 >> 24] << 24) | (inv[(s1 >> 16) & 255] << 16)
            | (inv[(s0 >> 8) & 255] << 8) | inv[s3 & 255]
        ) ^ last_key[2]
        u3 = (
            (inv[s3 >> 24] << 24) | (inv[(s2 >> 16) & 255] << 16)
            | (inv[(s1 >> 8) & 255] << 8) | inv[s0 & 255]
        ) ^ last_key[3]
        struct.pack_into(">4I", out, off, u0, u1, u2, u3)
    pad = out[-1]
    if pad < 1 or pad > 16 or out[-pad:] != bytes([pad]) * pad:
        raise ValueError("Invalid PKCS7 padding")
    return bytes(out[:-pad])


def source_bytes(raw, table_key=None, _expanded_key=None):
    if raw.startswith((b"\xff\xd8\xff", PNG_SIGNATURE)):
        return raw
    sep = raw.find(b"/a/a/")
    if 0 < sep <= 8 and raw[:sep].isdigit():
        c_len = int(raw[:sep])
        body = raw[sep + 5:]
        if c_len > 0 and len(body) > c_len:
            plain_part = body[:-c_len]
            if table_key or _expanded_key is not None:
                cipher_raw = base64.b64decode(body[-c_len:], validate=True)
                key_bytes = table_key.encode("utf-8") if isinstance(table_key, str) else table_key
                tail_b64 = aes_ecb_decrypt_pkcs7(cipher_raw, key_bytes, expanded=_expanded_key)
                if not re.fullmatch(rb"[A-Za-z0-9+/=\s]+", tail_b64):
                    raise ValueError("Invalid decrypted GSF tail")
                b64 = re.sub(rb"[^a-zA-Z0-9+/=]", b"", plain_part + tail_b64)
                out = base64.b64decode(b64 + b"=" * (-len(b64) % 4))
                if not out.startswith((b"\xff\xd8\xff", PNG_SIGNATURE)):
                    raise ValueError("Decrypted GSF payload has unknown image signature")
                return out
            b64 = re.sub(rb"[^a-zA-Z0-9+/=]", b"", plain_part)
            b64 = b64[:len(b64) - (len(b64) % 4)]
            return base64.b64decode(b64)
    start = min((i for marker in (b"/9j/", b"iVBORw0KGgo")
                 if (i := raw.find(marker)) >= 0), default=-1)
    if start < 0:
        raise ValueError("GSF image signature missing")
    b64 = re.sub(rb"[^a-zA-Z0-9+/=]", b"", raw[start:])
    return base64.b64decode(b64 + b"=" * (-len(b64) % 4))


def normalize_png(data):
    # GSF PNGs can end with junk bytes after IDAT or a partially written last chunk.
    pos = len(PNG_SIGNATURE)
    has_pixels = False
    while pos + 8 <= len(data):
        size, kind = struct.unpack_from(">I4s", data, pos)
        end = pos + 12 + size
        if not kind.isalpha():
            break
        if end > len(data):
            if kind == b"IDAT":
                pixels = data[pos + 8:pos + 8 + size]
                chunk = kind + pixels
                length = struct.pack(">I", len(pixels))
                crc = struct.pack(">I", zlib.crc32(chunk))
                return data[:pos] + length + chunk + crc + PNG_END
            break
        if kind == b"IEND":
            return data[:end]
        has_pixels |= kind == b"IDAT"
        pos = end
    return data[:pos] + PNG_END if has_pixels else data


def make_thumbnail(raw, table_key=None, _expanded_key=None):
    data = source_bytes(raw, table_key=table_key, _expanded_key=_expanded_key)
    if data.startswith(PNG_SIGNATURE):
        data = normalize_png(data)
    elif data.startswith(b"\xff\xd8\xff") and not data.endswith(b"\xff\xd9"):
        data = data + b"\xff\xd9"
    with Image.open(io.BytesIO(data)) as source:
        image = source.convert("RGBA" if "A" in source.getbands() or "transparency" in source.info else "RGB")
    image.thumbnail((WIDTH, max(1, round(image.height * WIDTH / image.width))), Image.Resampling.LANCZOS)
    out = io.BytesIO()
    image.save(out, "WEBP", quality=82, method=4)
    return out.getvalue()


def download(key):
    for attempt in range(3):
        try:
            with urlopen(CDN + key, timeout=25) as response:
                return response.read()
        except HTTPError as exc:
            if attempt == 2 or (exc.code not in (408, 429) and exc.code < 500):
                raise
        except (URLError, TimeoutError, HTTPException, OSError):
            if attempt == 2:
                raise
        time.sleep(2 ** attempt)


def write_atomic(path, contents):
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_bytes(contents)
    tmp.replace(path)


def asset_keys(cards, pool=None, limit=None):
    if pool:
        cards = (card for card in cards if card.get("cls") in (pool, "中立"))
    keys = (card.get("md5", "") + (card.get("imgExt") or ".jpg") for card in cards if card.get("md5"))
    return list(dict.fromkeys(key for key in keys if ASSET_KEY.fullmatch(key)))[:limit]


def build(site, cache, keys, jobs, table_key=None):
    output = site / THUMB_PATH
    output.mkdir(parents=True, exist_ok=True)
    expanded_key = _expand_decrypt_keys(table_key.encode("utf-8")) if table_key else None
    mode = "decrypted" if expanded_key else "stripped-tail"
    mode_cache = cache / mode
    mode_cache.mkdir(parents=True, exist_ok=True)
    print(f"Thumbnail decode mode: {mode}", flush=True)

    def build_one(key):
        filename = key + ".webp"
        cached = mode_cache / filename
        reused = cached.is_file()
        try:
            if not reused:
                write_atomic(cached, make_thumbnail(download(key), table_key=table_key, _expanded_key=expanded_key))
            target = output / filename
            if not target.is_file() or target.stat().st_size != cached.stat().st_size:
                write_atomic(target, cached.read_bytes())
            return key, reused, target.stat().st_size, None
        except (OSError, ValueError, HTTPException) as exc:
            return key, False, 0, exc

    available = []
    reused_count = total_bytes = errors = 0
    with ThreadPoolExecutor(max_workers=jobs) as executor:
        for i, (key, reused, byte_count, error) in enumerate(executor.map(build_one, keys), 1):
            if error is None:
                available.append(key)
                reused_count += reused
                total_bytes += byte_count
            else:
                errors += 1
                if errors <= 10:
                    print(f"Thumbnail {key}: {error}", file=sys.stderr, flush=True)
            if i % 500 == 0:
                print(f"Processed {i}/{len(keys)} cards", flush=True)
    write_atomic(output / "manifest.json",
                 json.dumps(available, separators=(",", ":")).encode("ascii"))
    print(f"Thumbnails: {len(available)}/{len(keys)} ({reused_count} reused, "
          f"{errors} fallback to original), {total_bytes / 1048576:.1f} MiB", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site-dir", type=Path, default=ROOT)
    parser.add_argument("--cache-dir", type=Path, default=ROOT / ".imgcache/card-thumbs-v2")
    parser.add_argument("--class-pool", help="Build one class and Neutral for local testing.")
    parser.add_argument("--limit", type=int, help="Limit the number of thumbnails for local testing.")
    parser.add_argument("--jobs", type=int, default=8)
    args = parser.parse_args()
    if args.jobs < 1 or (args.limit is not None and args.limit < 1):
        parser.error("--jobs and --limit must be positive")
    table_key = os.environ.get("SVE_TABLE_KEY", "").strip() or None
    if table_key and len(table_key.encode("utf-8")) not in (16, 24, 32):
        parser.error("SVE_TABLE_KEY must be 16, 24, or 32 UTF-8 bytes")
    cards = json.loads((args.site_dir / "data/cards.json").read_text(encoding="utf-8"))
    build(args.site_dir, args.cache_dir, asset_keys(cards, args.class_pool, args.limit), args.jobs,
          table_key=table_key)


if __name__ == "__main__":
    main()
