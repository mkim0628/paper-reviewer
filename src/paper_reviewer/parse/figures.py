"""Caption-anchored figure / table / algorithm extraction from a PDF (strategy C).

Idea
----
1. Find caption paragraphs ("Figure 3: ...", "Table 2. ...", "Algorithm 1 ...").
2. From each caption grow a region up (figures) or down (tables/algorithms) until we
   hit *body text* (sentence-like multi-line paragraph), a section heading, another
   caption, or the page's header/footer zone.
3. The figure bbox = union of graphics (raster images + vector drawings) and non-body
   text (axis labels, table cells) inside that region and inside the caption's
   column (or the full text width for ``figure*``).
4. Render the bbox at high DPI. Caption text is returned separately, so the review
   document can typeset it as real text.

Everything is geometric/heuristic; ``warnings`` flags crops that look suspicious.
"""
from __future__ import annotations

import itertools
import re
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path

import pymupdf

Rect = pymupdf.Rect

CAPTION_RE = re.compile(
    r"^\s*(?P<kind>Figure|Fig\.?|Table|Algorithm|Listing)\s*(?P<num>[A-Z]?\.?\d+(?:\.\d+)?)\s*(?P<delim>[:.|\-–—])?",
    re.IGNORECASE,
)
HEADING_RE = re.compile(r"^\s*(?:\d+(?:\.\d+)*\.?|[A-Z]\.|Appendix\b)\s+[A-Z]")
WATERMARK_RE = re.compile(r"^arXiv:\d{4}\.\d{4,5}")


# --------------------------------------------------------------------------- model
@dataclass
class Block:
    bbox: Rect
    text: str
    nlines: int
    size: float
    bold: bool
    wpl: float  # words per line
    alpha: float  # alphabetic fraction
    horizontal: bool
    page: int
    is_caption: bool = False
    is_hf: bool = False  # header/footer
    in_graphic_box: bool = False
    is_heading: bool = False

    @property
    def body_like(self) -> bool:
        """Paragraph of running text (not a label, table row, or boxed figure text)."""
        return (
            self.horizontal
            and not self.is_hf
            and not self.in_graphic_box
            and self.nlines >= 2
            and self.wpl >= 5.5
            and self.alpha >= 0.72
        )


@dataclass
class Extracted:
    label: str  # "Figure 3"
    kind: str  # figure | table | algorithm
    number: str
    page: int  # 1-based
    caption: str
    bbox: list[float]
    caption_bbox: list[float]
    image: str | None = None
    direction: str = ""
    warnings: list[str] = field(default_factory=list)

    def to_json(self) -> dict:
        return {k: v for k, v in self.__dict__.items() if not k.startswith('_')}


# ---------------------------------------------------------------------- page parsing
def _norm_kind(k: str) -> str:
    k = k.lower().rstrip(".")
    return {"fig": "figure", "listing": "algorithm"}.get(k, k)


def _line_text(ln: dict) -> str:
    return "".join(s["text"] for s in ln["spans"])


def _line_is_caption_start(ln: dict) -> bool:
    t = _line_text(ln)
    m = CAPTION_RE.match(t)
    if not m:
        return False
    spans = [sp for sp in ln["spans"] if sp["text"].strip()]
    bold = bool(spans) and (spans[0]["flags"] & 16 or "bold" in spans[0]["font"].lower())
    delim = t[m.end("num"): m.end("num") + 1] in (":", ".", "|", "-", "–", "—")
    return bool(bold or delim)


def _make_block(lines: list[dict], pno: int) -> Block | None:
    sizes: Counter = Counter()
    bold_chars = chars = words = alpha = 0
    text_lines = []
    horizontal = True
    bbox: Rect | None = None
    for ln in lines:
        if abs(ln["dir"][1]) > 0.1:
            horizontal = False
        t = _line_text(ln)
        text_lines.append(t)
        lr = Rect(ln["bbox"])
        bbox = lr if bbox is None else bbox | lr
        for sp in ln["spans"]:
            n = len(sp["text"].strip())
            if not n:
                continue
            sizes[round(sp["size"] * 2) / 2] += n
            chars += n
            if sp["flags"] & 16 or "bold" in sp["font"].lower():
                bold_chars += n
        words += len(t.split())
        alpha += sum(c.isalpha() for c in t)
    text = "\n".join(text_lines).strip()
    if not text or not sizes:
        return None
    total = max(1, sum(len(t.replace(" ", "")) for t in text_lines))
    return Block(
        bbox=bbox, text=text, nlines=len(lines), size=sizes.most_common(1)[0][0],
        bold=bold_chars > 0.6 * max(1, chars), wpl=words / len(lines),
        alpha=alpha / total, horizontal=horizontal, page=pno,
    )


def _read_blocks(page: pymupdf.Page, pno: int) -> list[Block]:
    out: list[Block] = []
    for b in page.get_text("dict")["blocks"]:
        if b.get("type") != 0:
            continue
        lines = b["lines"]
        # PDFs often fuse a sub-caption "(b) ..." and the next "Figure N." into one block
        cuts = [0] + [i for i in range(1, len(lines)) if _line_is_caption_start(lines[i])] + [len(lines)]
        for a, z in zip(cuts, cuts[1:]):
            blk = _make_block(lines[a:z], pno)
            if blk:
                out.append(blk)
    return out


def _furniture(doc: pymupdf.Document) -> set[tuple]:
    """Thin rules (header/footer bars) repeating at the same position on >=30% of pages."""
    n = len(doc)
    if n < 3:
        return set()
    cnt: Counter = Counter()
    for page in doc:
        seen = set()
        for d in page.get_drawings():
            r = d["rect"]
            if min(r.width, r.height) < 3:
                seen.add((round(r.x0 / 3), round(r.y0 / 3), round(r.x1 / 3), round(r.y1 / 3)))
        cnt.update(seen)
    return {k for k, c in cnt.items() if c >= max(3, int(0.3 * n))}


def _graphics(page: pymupdf.Page, furniture: set[tuple] | None = None) -> tuple[list[Rect], list[Rect]]:
    """(content graphics, enclosing boxes). Content = images + vector paths."""
    pr = page.rect
    page_area = pr.get_area()
    gfx: list[Rect] = []
    boxes: list[Rect] = []
    for info in page.get_image_info():
        r = Rect(info["bbox"])
        if r.get_area() > 4 and r.get_area() < 0.95 * page_area:
            gfx.append(r)
    for d in page.get_drawings():
        r = Rect(d["rect"])
        if r.is_empty and r.width == 0 and r.height == 0:
            continue
        if furniture and (round(r.x0 / 3), round(r.y0 / 3), round(r.x1 / 3), round(r.y1 / 3)) in furniture:
            continue
        a = r.get_area()
        if a > 0.85 * page_area:  # page background / frame
            continue
        # keep hairlines (width or height ~0) but make them non-empty
        if r.width < 0.01:
            r.x1 = r.x0 + 0.01
        if r.height < 0.01:
            r.y1 = r.y0 + 0.01
        gfx.append(r)
        if r.width > 30 and r.height > 10 and a < 0.6 * page_area:
            boxes.append(r)
    return gfx, boxes


def _detect_header_footer(all_blocks: list[list[Block]], page_h: float) -> None:
    """Mark blocks whose (digit-normalised) text repeats at the same y on many pages."""
    n = len(all_blocks)
    if n < 3:
        return
    keyc: Counter = Counter()
    keys: dict[int, list[tuple]] = {}
    for blocks in all_blocks:
        seen = set()
        for b in blocks:
            if b.nlines > 2 or len(b.text) > 120:
                continue
            k = (round(b.bbox.y0 / 6), re.sub(r"\d+", "#", b.text.strip().lower()))
            if k in seen:
                continue
            seen.add(k)
            keyc[k] += 1
    thr = max(3, int(0.3 * n))
    for blocks in all_blocks:
        for b in blocks:
            if WATERMARK_RE.match(b.text.strip()):
                b.is_hf = True
                continue
            k = (round(b.bbox.y0 / 6), re.sub(r"\d+", "#", b.text.strip().lower()))
            near_edge = b.bbox.y1 < 0.10 * page_h or b.bbox.y0 > 0.90 * page_h
            if near_edge and keyc.get(k, 0) >= thr:
                b.is_hf = True
            # bare page numbers
            elif near_edge and re.fullmatch(r"\d{1,4}", b.text.strip()):
                b.is_hf = True


# ---------------------------------------------------------------------- captions
def _find_captions(blocks: list[Block], body_size: float) -> list[tuple[Block, re.Match]]:
    caps = []
    for b in blocks:
        if b.is_hf or not b.horizontal:
            continue
        m = CAPTION_RE.match(b.text)
        if not m:
            continue
        first_line = b.text.split("\n", 1)[0]
        # distinguish real captions from "Figure 3 shows ..." sentences
        has_delim = bool(m.group("delim")) and first_line[m.end("num"): m.end("num") + 2].strip()[:1] in ":.|-–—"
        if not (has_delim or b.bold):
            continue
        # "Table 1. Foo" fine; "Figure 3. shows" unlikely. Skip lines that are clearly a sentence
        rest = b.text[m.end():].strip()
        if not rest and b.nlines == 1 and not b.bold:
            continue
        caps.append((b, m))
    return caps


def _caption_extent(cap: Block, blocks: list[Block]) -> tuple[Rect, str]:
    """Merge continuation blocks (same column, tight gap, similar size)."""
    rect = Rect(cap.bbox)
    texts = [cap.text]
    cur = cap
    below = sorted((b for b in blocks if b is not cap), key=lambda b: b.bbox.y0)
    for b in below:
        if b.is_hf or b.is_caption or not b.horizontal:
            continue
        gap = b.bbox.y0 - cur.bbox.y1
        if gap < -1 or gap > 3.5:
            continue
        ov = min(b.bbox.x1, cur.bbox.x1) - max(b.bbox.x0, cur.bbox.x0)
        if ov < 0.5 * min(b.bbox.width, cur.bbox.width):
            continue
        if abs(b.size - cap.size) > 1.0 or CAPTION_RE.match(b.text):
            continue
        if b.wpl < 3.5 or b.alpha < 0.6:  # table cells / labels, not caption prose
            continue
        if HEADING_RE.match(b.text) and b.nlines == 1 and b.bold:
            continue
        rect |= b.bbox
        texts.append(b.text)
        cur = b
    return rect, _clean_caption(" ".join(texts))


def _clean_caption(t: str) -> str:
    t = re.sub(r"(\w)-\n(?=[a-z])", r"\1", t)  # de-hyphenate line breaks
    t = t.replace("\n", " ")
    t = re.sub(r"\s+", " ", t).strip()
    return t


# ------------------------------------------------------------------------ layout
@dataclass
class Layout:
    text_l: float
    text_r: float
    mid: float
    two_col: bool
    cols: list[tuple[float, float]]


def _doc_layout(all_blocks: list[list[Block]], page_w: float) -> Layout:
    body = [b for bl in all_blocks for b in bl if b.body_like and b.bbox.width > 0.15 * page_w]
    if not body:
        return Layout(0.1 * page_w, 0.9 * page_w, page_w / 2, False, [(0.1 * page_w, 0.9 * page_w)])
    text_l = min(b.bbox.x0 for b in body)
    text_r = max(b.bbox.x1 for b in body)
    tw = text_r - text_l
    mid = (text_l + text_r) / 2
    narrow = [b for b in body if b.bbox.width < 0.6 * tw]
    two_col = len(narrow) > 0.6 * len(body)
    if not two_col:
        return Layout(text_l, text_r, mid, False, [(text_l, text_r)])
    left = [b for b in narrow if (b.bbox.x0 + b.bbox.x1) / 2 < mid]
    right = [b for b in narrow if (b.bbox.x0 + b.bbox.x1) / 2 >= mid]
    cols = [
        (min(b.bbox.x0 for b in left), max(b.bbox.x1 for b in left)),
        (min(b.bbox.x0 for b in right), max(b.bbox.x1 for b in right)),
    ]
    return Layout(text_l, text_r, mid, True, cols)


# ------------------------------------------------------------------------ region
def _overlap_frac(r: Rect, x0: float, x1: float) -> float:
    ov = min(r.x1, x1) - max(r.x0, x0)
    return max(0.0, ov) / max(1e-6, min(r.width, x1 - x0))


def _is_boundary(b: Block, cap_rects: list[Rect]) -> bool:
    if b.is_hf:
        return False
    if b.body_like:
        return True
    if b.is_heading or (b.horizontal and b.nlines == 1 and b.bold and HEADING_RE.match(b.text)):
        return True
    return any(b.bbox.intersects(c) for c in cap_rects)


def _grow(
    direction: str,
    cap_rect: Rect,
    xr: tuple[float, float],
    blocks: list[Block],
    gfx: list[Rect],
    other_caps: list[Rect],
    page: pymupdf.Rect,
    clip_x: bool = True,
) -> tuple[Rect | None, float, Rect | None]:
    """Return (content bbox, score, region) for a region grown from the caption in ``direction``."""
    x0, x1 = xr
    top_lim = 0.0
    bot_lim = page.height
    hf = [b for b in blocks if b.is_hf]
    # header/footer zones constrain the region
    for b in hf:
        if b.bbox.y1 <= page.height * 0.5:
            top_lim = max(top_lim, b.bbox.y1)
        else:
            bot_lim = min(bot_lim, b.bbox.y0)

    if direction == "up":
        lo, hi = top_lim, cap_rect.y0
        for b in blocks:
            if b.bbox.y1 <= cap_rect.y0 + 1 and _overlap_frac(b.bbox, x0, x1) >= 0.5 and _is_boundary(b, other_caps):
                lo = max(lo, b.bbox.y1)
        for c in other_caps:
            if c.y1 <= cap_rect.y0 + 1 and min(c.x1, x1) - max(c.x0, x0) > 20:
                lo = max(lo, c.y1)
    else:
        lo, hi = cap_rect.y1, bot_lim
        for b in blocks:
            if b.bbox.y0 >= cap_rect.y1 - 1 and _overlap_frac(b.bbox, x0, x1) >= 0.5 and _is_boundary(b, other_caps):
                hi = min(hi, b.bbox.y0)
        for c in other_caps:
            if c.y0 >= cap_rect.y1 - 1 and min(c.x1, x1) - max(c.x0, x0) > 20:
                hi = min(hi, c.y0)
    if hi - lo < 8:
        return None, 0.0, None

    region = Rect(x0 - 4, lo, x1 + 4, hi)
    union: Rect | None = None
    score = 0.0

    def add(r: Rect, w: float, clip_x: bool = True) -> None:
        nonlocal union, score
        c = (r & region) if clip_x else Rect(r.x0, max(r.y0, region.y0), r.x1, min(r.y1, region.y1))
        if c.is_empty and not (c.width >= 0 and c.height >= 0 and not r.is_empty):
            return
        union = Rect(c) if union is None else union | c
        score += w

    for r in gfx:
        cx, cy = (r.x0 + r.x1) / 2, (r.y0 + r.y1) / 2
        if region.x0 <= cx <= region.x1 and region.y0 <= cy <= region.y1:
            # clip to region but allow overshoot in x for wide drawings inside column
            add(r, max(r.get_area(), 4.0) ** 0.5, clip_x=clip_x)
    for b in blocks:
        if b.is_hf or b.is_caption or b.body_like:
            continue
        if region.contains(b.bbox) or (b.bbox & region).get_area() > 0.8 * b.bbox.get_area():
            add(b.bbox, 6.0)
    return union, score, region


def _extract_page(
    pno: int,
    page: pymupdf.Page,
    blocks: list[Block],
    caps: list[tuple[Block, re.Match]],
    layout: Layout,
    priors: dict[str, str] | None = None,
    furniture: set[tuple] | None = None,
) -> list[tuple[Extracted, Rect]]:
    gfx, boxes = _graphics(page, furniture)
    for b in blocks:
        b.in_graphic_box = any(
            r.contains(b.bbox + (-1, -1, 1, 1)) and r.get_area() < 0.5 * page.rect.get_area() for r in boxes
        )
    # re-flag as captions (needed by _is_boundary through other_caps rects instead)
    cap_info = []
    for cb, m in caps:
        cb.is_caption = True
    for cb, m in caps:
        rect, text = _caption_extent(cb, blocks)
        cap_info.append((cb, m, rect, text))

    entries: list = []
    for cb, m, crect, ctext in cap_info:
        kind = _norm_kind(m.group("kind"))
        num = m.group("num").strip(".")
        others = [c[2] for c in cap_info if c[0] is not cb]
        prefer = (priors or {}).get(kind) or ("up" if kind == "figure" else "down")

        # candidate x-ranges
        full = (layout.text_l, layout.text_r)
        tw = layout.text_r - layout.text_l
        # captions sitting side by side at (roughly) the same height split the width between them
        left_nb = [o for o in others if abs(o.y0 - crect.y0) < 60 and o.x1 <= crect.x0 + 2 and o.width < 0.55 * tw]
        right_nb = [o for o in others if abs(o.y0 - crect.y0) < 60 and o.x0 >= crect.x1 - 2 and o.width < 0.55 * tw]
        cands: list[tuple[str, tuple[float, float]]]
        if crect.width <= 0.55 * tw and (left_nb or right_nb):
            lo = (max(o.x1 for o in left_nb) + crect.x0) / 2 if left_nb else layout.text_l
            hi = (crect.x1 + min(o.x0 for o in right_nb)) / 2 if right_nb else layout.text_r
            cands = [("side", (lo, hi))]
        elif not layout.two_col and crect.width <= 0.55 * tw:
            # centred short caption OR a wrap-figure sitting beside the text: try both
            cands = [("full", full), ("narrow", (crect.x0 - 6, crect.x1 + 6))]
        elif not layout.two_col or crect.width > 0.55 * tw:
            cands = [("full", full)]
        else:
            cx = (crect.x0 + crect.x1) / 2
            col = layout.cols[0] if cx < layout.mid else layout.cols[1]
            cands = [("col", col)]
            if abs(cx - layout.mid) < 0.12 * tw:
                cands.append(("full", full))

        # best candidate per direction (over the candidate x-ranges)
        cand: dict[str, tuple[float, Rect, str, Rect]] = {}
        for xname, xr in cands:
            for d in ("up", "down"):
                u, s, reg = _grow(d, crect, xr, blocks, gfx, others, page.rect, clip_x=(xname != "narrow"))
                if u is None:
                    continue
                if xname == "full" and len(cands) > 1 and layout.two_col:
                    # ambiguous centred caption: only accept full width if content spans both columns
                    gap = 0.12 * tw
                    if not (u.x0 < layout.mid - gap and u.x1 > layout.mid + gap):
                        continue
                if d not in cand or s > cand[d][0]:
                    cand[d] = (s, u, xname, reg)
        entries.append((cb, kind, num, crect, ctext, prefer, cand))

    # ---- page-level assignment: no two captions may claim the same content
    def _padded(c: tuple[float, Rect, str, Rect], d: str, crect: Rect) -> Rect:
        _, u, _, reg = c
        pad = 3.0
        bb = Rect(u.x0 - pad, u.y0 - pad, u.x1 + pad, u.y1 + pad) & page.rect
        bb.y0 = max(bb.y0, reg.y0 + 0.5)
        bb.y1 = min(bb.y1, reg.y1 - 0.5)
        if d == "up":
            bb.y1 = min(bb.y1, crect.y0 - 1.0)
        else:
            bb.y0 = max(bb.y0, crect.y1 + 1.0)
        return bb

    options: list[list[tuple[str | None, float, Rect | None]]] = []
    for cb, kind, num, crect, ctext, prefer, cand in entries:
        opts: list[tuple[str | None, float, Rect | None]] = [(None, 0.0, None)]
        for d, c in cand.items():
            opts.append((d, c[0] * (1.6 if d == prefer else 1.0), _padded(c, d, crect)))
        options.append(opts)

    def _conflict(r1: Rect | None, r2: Rect | None) -> bool:
        if r1 is None or r2 is None:
            return False
        return (r1 & r2).get_area() > 0.2 * min(r1.get_area(), r2.get_area())

    n = len(entries)
    if 0 < n <= 8:
        best_combo, best_total = None, -1e18
        for combo in itertools.product(*[range(len(o)) for o in options]):
            tot = sum(options[i][k][1] for i, k in enumerate(combo))
            for i in range(n):
                for j in range(i + 1, n):
                    if _conflict(options[i][combo[i]][2], options[j][combo[j]][2]):
                        tot -= 1e9  # overlapping claims are (almost) never acceptable
            if tot > best_total:
                best_total, best_combo = tot, combo
        chosen = list(best_combo)
    else:  # too many captions for brute force: independent best choice
        chosen = [max(range(len(o)), key=lambda k: o[k][1]) for o in options]

    results: list[tuple[Extracted, Rect]] = []
    for (cb, kind, num, crect, ctext, prefer, cand), opts, k in zip(entries, options, chosen):
        label = f"{kind.capitalize()} {num}"
        d, _, bbox = opts[k]
        if d is None:
            ex = Extracted(label, kind, num, pno + 1, ctext, [0, 0, 0, 0], list(crect), None, "", ["no-content-found"])
            results.append((ex, Rect()))
            continue
        warnings: list[str] = []
        if bbox.get_area() < 1500:
            warnings.append("tiny-region")
        if bbox.get_area() > 0.7 * page.rect.get_area():
            warnings.append("huge-region")
        inner = [b for b in blocks if b.body_like and (b.bbox & bbox).get_area() > 0.5 * b.bbox.get_area()]
        if inner:
            warnings.append(f"body-text-inside({len(inner)})")
        raw = {dd: c[0] for dd, c in cand.items()}
        ex = Extracted(label, kind, num, pno + 1, ctext, [round(v, 2) for v in bbox], [round(v, 2) for v in crect], None, d, warnings)
        ex._raw = raw  # type: ignore[attr-defined]  # for document-level prior voting
        results.append((ex, bbox))
    return results


# ------------------------------------------------------------------------- public
def extract_figures(pdf_path: Path | str, out_dir: Path | str, *, dpi: int = 250) -> list[Extracted]:
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    doc = pymupdf.open(str(pdf_path))
    all_blocks = [_read_blocks(p, i) for i, p in enumerate(doc)]
    page_h = doc[0].rect.height
    _detect_header_footer(all_blocks, page_h)
    layout = _doc_layout(all_blocks, doc[0].rect.width)
    sizes = Counter()
    for bl in all_blocks:
        for b in bl:
            if b.body_like:
                sizes[b.size] += len(b.text)
    body_size = sizes.most_common(1)[0][0] if sizes else 10.0

    furniture = _furniture(doc)
    for bl in all_blocks:
        for b in bl:
            flat = " ".join(b.text.split())
            b.is_heading = bool(
                b.horizontal and not b.is_hf and len(flat.split()) <= 12
                and re.match(r"^(?:\d+(?:\.\d+)*\.?|[A-Z]\.)\s+[A-Z]", flat)
                and (
                    (b.nlines == 1 and b.size >= body_size - 0.01)
                    or (b.nlines <= 2 and (b.bold or b.size >= body_size + 0.5))
                )
            )

    def run(priors: dict[str, str] | None) -> dict[tuple[str, str], tuple[Extracted, Rect]]:
        out: dict[tuple[str, str], tuple[Extracted, Rect]] = {}
        for pno, page in enumerate(doc):
            blocks = all_blocks[pno]
            caps = _find_captions(blocks, body_size)
            for ex, bbox in _extract_page(pno, page, blocks, caps, layout, priors, furniture):
                key = (ex.kind, ex.number)
                if key in out:
                    # duplicate label: either a body sentence that looks like a caption or a
                    # continuation. Keep the one with the most graphics next to it.
                    def strength(e: Extracted) -> float:
                        return max(getattr(e, "_raw", {}).values(), default=0.0)

                    if strength(ex) <= strength(out[key][0]):
                        continue
                out[key] = (ex, bbox)
        return out

    # pass 1 with default priors; then let unambiguous captions vote on each kind's usual direction
    found = run(None)
    votes: dict[str, Counter] = {}
    for (kind, _), (ex, _) in found.items():
        raw = getattr(ex, "_raw", {})
        if ex.direction and raw.get(ex.direction, 0) > 2.5 * raw.get("down" if ex.direction == "up" else "up", 0):
            votes.setdefault(kind, Counter())[ex.direction] += 1
    priors = {k: c.most_common(1)[0][0] for k, c in votes.items() if sum(c.values()) >= 2}
    if priors:
        found = run(priors)

    results: list[Extracted] = []
    for (kind, num), (ex, bbox) in sorted(found.items(), key=lambda kv: (kv[1][0].page, kv[1][1].y0 if kv[1][1] else 0)):
        if not bbox.is_empty and ex.bbox != [0, 0, 0, 0]:
            fname = f"{kind}_{num.replace('.', '_')}.png"
            pix = doc[ex.page - 1].get_pixmap(clip=bbox, dpi=dpi, alpha=False)
            pix.save(str(out_dir / fname))
            ex.image = fname
        results.append(ex)

    # two crops covering the same pixels usually means one grabbed the other's content
    by_page: dict[int, list[Extracted]] = {}
    for e in results:
        if e.image:
            by_page.setdefault(e.page, []).append(e)
    for es in by_page.values():
        for i, a in enumerate(es):
            for b in es[i + 1:]:
                ra, rb = Rect(a.bbox), Rect(b.bbox)
                inter = (ra & rb).get_area()
                if inter > 0.2 * min(ra.get_area(), rb.get_area()):
                    a.warnings.append(f"overlaps:{b.label}")
                    b.warnings.append(f"overlaps:{a.label}")

    # gaps in numbering (e.g., Figure 4 missing) are a strong sign of a missed caption
    for kind in ("figure", "table"):
        nums = sorted(int(e.number) for e in results if e.kind == kind and e.number.isdigit())
        if nums:
            missing = [n for n in range(1, nums[-1] + 1) if n not in nums]
            for n in missing:
                for e in results:
                    if e.kind == kind and e.number.isdigit() and int(e.number) == nums[-1]:
                        e.warnings.append(f"numbering-gap:{kind} {n} not found")
                        break
    doc.close()
    return results
