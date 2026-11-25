"""Paper templates for blank PDF pages. Geometry in PDF points, origin top-left.

KEEP IN SYNC with web/src/lib/paper.ts, which draws the same layers in the
viewer. Used by the notes export (blank pages) and "New sheet".
"""
from __future__ import annotations

import re

KINDS = ("blank", "lined", "grid", "dots", "cornell")
A4 = (595.0, 842.0)

_LINE = "#bfd0e6"
_FAINT = "#d3dae6"

# (color, width, round, segments[[x1, y1, x2, y2]])
Layer = tuple[str, float, bool, list[list[float]]]


def paper_of(slot: str) -> str:
    """Template of a page slot: blank pages are `b:<id>` or `b:<id>.<kind>`."""
    parts = slot.split(".")
    return parts[1] if slot.startswith("b:") and len(parts) > 1 and parts[1] in KINDS else "blank"


def layers(kind: str, w: float, h: float) -> list[Layer]:
    if kind == "lined":
        ys = []
        y = 72
        while y <= h - 36:
            ys.append([0, y, w, y])
            y += 26
        return [(_LINE, 0.7, False, ys), ("#f0a3a3", 0.8, False, [[58, 0, 58, h]])]
    if kind == "grid":
        segs = []
        x = 20
        while x < w:
            segs.append([x, 0, x, h])
            x += 20
        y = 20
        while y < h:
            segs.append([0, y, w, y])
            y += 20
        return [(_FAINT, 0.5, False, segs)]
    if kind == "dots":
        segs = []
        x = 20
        while x < w:
            y = 20
            while y < h:
                segs.append([x, y, x, y])
                y += 20
            x += 20
        return [("#8d98ab", 1.6, True, segs)]
    if kind == "cornell":
        cue = int(w * 0.28 + 0.5)
        total = h - 120
        rules = []
        y = 90
        while y < total:
            rules.append([cue, y, w, y])
            y += 26
        return [
            (_FAINT, 0.5, False, rules),
            ("#9aa7bb", 0.9, False, [[0, 64, w, 64], [cue, 64, cue, total], [0, total, w, total]]),
        ]
    return []


def _rgb(hex_color: str) -> tuple[float, float, float]:
    m = re.fullmatch(r"#?([0-9a-fA-F]{6})", hex_color)
    v = int(m.group(1), 16) if m else 0
    return ((v >> 16) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255)


def draw(page, kind: str) -> None:
    """Paint the template onto a PyMuPDF page."""
    import fitz  # pymupdf

    w, h = page.rect.width, page.rect.height
    for color, width, rnd, segs in layers(kind, w, h):
        shape = page.new_shape()
        for x1, y1, x2, y2 in segs:
            if rnd and x1 == x2 and y1 == y2:
                shape.draw_circle(fitz.Point(x1, y1), width / 2)
            else:
                shape.draw_line(fitz.Point(x1, y1), fitz.Point(x2, y2))
        if rnd:
            shape.finish(color=None, fill=_rgb(color))
        else:
            shape.finish(color=_rgb(color), width=width)
        shape.commit()


def new_sheet(kind: str) -> bytes:
    """A one-page A4 PDF with the template drawn on it."""
    import fitz  # pymupdf

    doc = fitz.open()
    page = doc.new_page(width=A4[0], height=A4[1])
    draw(page, kind)
    return doc.tobytes(garbage=3, deflate=True)
