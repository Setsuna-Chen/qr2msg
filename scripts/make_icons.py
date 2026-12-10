#!/usr/bin/env python3
"""生成扩展图标：紫罗兰圆角方 + 白色消息气泡 + 紫色对勾。

纯 numpy 光栅化（SDF + 4x 超采样），输出带 alpha 的 PNG，
不依赖 PIL / ImageMagick。
"""
import struct
import zlib
import pathlib

import numpy as np

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = ROOT / 'icons'

# ---------------------------------------------------------------- 调色板
C_TOP = np.array([0x9a, 0x94, 0xf7], dtype=np.float64) / 255
C_MID = np.array([0x66, 0x60, 0xe2], dtype=np.float64) / 255
C_BOT = np.array([0x4a, 0x45, 0xc3], dtype=np.float64) / 255
C_WHITE = np.array([1.0, 1.0, 1.0])
C_CHECK = np.array([0x54, 0x50, 0xd8], dtype=np.float64) / 255


def rounded_rect_sdf(px, py, cx, cy, hw, hh, r):
    dx = np.abs(px - cx) - (hw - r)
    dy = np.abs(py - cy) - (hh - r)
    outside = np.hypot(np.maximum(dx, 0), np.maximum(dy, 0))
    inside = np.minimum(np.maximum(dx, dy), 0)
    return outside + inside - r


def in_triangle(px, py, a, b, c):
    def edge(p, q):
        return (px - p[0]) * (q[1] - p[1]) - (py - p[1]) * (q[0] - p[0])

    d1 = edge(a, b)
    d2 = edge(b, c)
    d3 = edge(c, a)
    neg = (d1 < 0) | (d2 < 0) | (d3 < 0)
    pos = (d1 > 0) | (d2 > 0) | (d3 > 0)
    return ~(neg & pos)


def seg_dist(px, py, a, b):
    ax, ay = a
    bx, by = b
    vx, vy = bx - ax, by - ay
    wx, wy = px - ax, py - ay
    t = np.clip((wx * vx + wy * vy) / (vx * vx + vy * vy), 0, 1)
    return np.hypot(wx - t * vx, wy - t * vy)


def smooth_grad(t):
    """0..1 之间做三段线性插值。"""
    t = np.clip(t, 0, 1)
    out = np.empty(t.shape + (3,))
    lo = t < 0.52
    a = (t / 0.52)[..., None]
    b = ((t - 0.52) / 0.48)[..., None]
    out[...] = np.where(lo[..., None],
                        C_TOP + (C_MID - C_TOP) * a,
                        C_MID + (C_BOT - C_MID) * b)
    return out


def render(size, ss=4):
    """返回 (size,size,4) float 0..1 的 RGBA。"""
    n = size * ss
    ys, xs = np.mgrid[0:n, 0:n]
    px = (xs + 0.5) / n          # 0..1
    py = (ys + 0.5) / n
    unit = 1.0 / n               # 一个子像素的归一化长度

    # ---- 底板 ----
    body = rounded_rect_sdf(px, py, 0.5, 0.5, 0.5, 0.5, 0.258)
    body_cov = np.clip(0.5 - body / unit, 0, 1)

    # ---- 底色：斜向渐变 ----
    t = np.clip((px + py) / 2, 0, 1)
    color = smooth_grad(t)

    # 顶部柔光
    gx, gy = (px - 0.29) / 0.74, (py - 0.06) / 0.43
    g = np.clip(1 - np.hypot(gx, gy), 0, 1)
    color = color + (C_WHITE - color) * (g ** 1.5 * 0.22)[..., None]

    # 右下微光
    hx, hy = (px - 0.88) / 0.43, (py - 0.91) / 0.43
    h = np.clip(1 - np.hypot(hx, hy), 0, 1)
    color = color + (C_WHITE - color) * (h ** 2 * 0.10)[..., None]

    # ---- 气泡：圆角矩形 + 尾巴 ----
    grow = 0.012 if size <= 16 else 0.0
    bub = rounded_rect_sdf(px, py, 0.5, 0.4316 + grow * 0.3,
                           0.2695 + grow, 0.1797 + grow, 0.1094)
    bub_cov = np.clip(0.5 - bub / unit, 0, 1)
    tri = in_triangle(px, py, (0.4375, 0.6113), (0.3184, 0.7012), (0.3066, 0.6113))
    tri_cov = tri.astype(np.float64)

    # 尾尖按距离做一点修圆，避免 16px 下出现锯齿硬边
    bubble_cov = np.maximum(bub_cov, tri_cov * np.clip(1 - 0.0, 0, 1))
    color = color + (C_WHITE - color) * bubble_cov[..., None]

    # ---- 对勾 ----
    # 尺寸越小线越粗：16px 上 0.8~0.9 像素才认得出来
    hw = 0.0293 if size > 24 else (0.0400 if size > 16 else 0.0560)
    a = (0.4004, 0.4375)
    b = (0.4766, 0.5137)
    c = (0.6113, 0.3672)
    d = np.minimum(seg_dist(px, py, a, b), seg_dist(px, py, b, c)) - hw
    check_cov = np.clip(0.5 - d / unit, 0, 1)
    color = color + (C_CHECK - color) * check_cov[..., None]

    # ---- 合成 alpha ----
    alpha = body_cov
    rgb = color
    rgba = np.concatenate([rgb, alpha[..., None]], axis=2)

    # 4x 超采样降采样
    if ss > 1:
        rgba = rgba.reshape(size, ss, size, ss, 4).mean(axis=(1, 3))

    # 圆角外的像素把颜色一起抹掉，避免边缘出现杂色描边
    rgba[..., :3] *= rgba[..., 3:4]
    return np.clip(rgba, 0, 1)


def write_png(path, rgba):
    h, w, _ = rgba.shape
    # 未预乘（浏览器按 straight alpha 处理），这里把颜色还原回去
    rgb = rgba[..., :3]
    a = rgba[..., 3:4]
    straight = np.where(a > 0, rgb / np.maximum(a, 1e-6), 0)
    data = np.concatenate([straight, a], axis=2)
    buf = (np.clip(data, 0, 1) * 255 + 0.5).astype(np.uint8)

    raw = b''.join(b'\x00' + buf[y].tobytes() for y in range(h))

    def chunk(tag, payload):
        return (struct.pack('>I', len(payload)) + tag + payload
                + struct.pack('>I', zlib.crc32(tag + payload) & 0xffffffff))

    ihdr = struct.pack('>IIBBBBB', w, h, 8, 6, 0, 0, 0)
    png = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', ihdr)
           + chunk(b'IDAT', zlib.compress(raw, 9)) + chunk(b'IEND', b''))
    path.write_bytes(png)


if __name__ == '__main__':
    for s in (16, 48, 128, 512):
        write_png(OUT / f'icon{s}.png', render(s))
        print('icon%d.png' % s, 'ok')
