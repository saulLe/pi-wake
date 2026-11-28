#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""用 Python 标准库生成 Pi Admin 的 PNG / ICNS 图标（无第三方依赖）。"""
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ICONSET = os.path.join(HERE, "iconset.iconset")
PUBLIC_ICONS = os.path.join(os.path.dirname(HERE), "public", "icons")


def make_png(path, size):
    w = h = size
    raw = bytearray()
    radius = size * 0.22
    for y in range(h):
        raw.append(0)  # PNG filter: none
        for x in range(w):
            dx = max(radius - x, 0, x - (w - 1 - radius))
            dy = max(radius - y, 0, y - (h - 1 - radius))
            if dx * dx + dy * dy > radius * radius:
                raw += bytes((0, 0, 0, 0))
                continue
            t = (x + y) / float(2 * size)
            r = int(120 + (56 - 120) * t)
            g = int(96 + (140 - 96) * t)
            b = int(250 + (255 - 250) * t)
            white = (
                (0.26 * size <= y <= 0.32 * size and 0.28 * size <= x <= 0.72 * size)
                or (0.32 * size <= y <= 0.74 * size and 0.34 * size <= x <= 0.40 * size)
                or (0.32 * size <= y <= 0.74 * size and 0.60 * size <= x <= 0.66 * size)
            )
            raw += bytes((255, 255, 255, 255) if white else (r, g, b, 255))

    def chunk(tag, data):
        return (struct.pack(">I", len(data)) + tag + data
                + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF))

    out = b"\x89PNG\r\n\x1a\n"
    out += chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
    out += chunk(b"IDAT", zlib.compress(bytes(raw), 9))
    out += chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(out)


def main():
    os.makedirs(ICONSET, exist_ok=True)
    os.makedirs(PUBLIC_ICONS, exist_ok=True)
    sizes = {
        "icon_16x16.png": 16,
        "icon_16x16@2x.png": 32,
        "icon_32x32.png": 32,
        "icon_32x32@2x.png": 64,
        "icon_128x128.png": 128,
        "icon_128x128@2x.png": 256,
        "icon_256x256.png": 256,
        "icon_256x256@2x.png": 512,
        "icon_512x512.png": 512,
        "icon_512x512@2x.png": 1024,
    }
    for name, size in sizes.items():
        make_png(os.path.join(ICONSET, name), size)
    make_png(os.path.join(PUBLIC_ICONS, "icon-192.png"), 192)
    make_png(os.path.join(PUBLIC_ICONS, "icon-512.png"), 512)
    print("generated:", ICONSET, PUBLIC_ICONS)


if __name__ == "__main__":
    main()
