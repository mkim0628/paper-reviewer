"""Regression tests for figure extraction on real papers (need network the first time; PDFs are cached).

Each assertion encodes a failure that was found by eyeballing crops, so it should stay fixed:
  * ResNet Table 4/5: stacked tables whose captions are *below* them used to claim the same content.
  * FlashAttention Table 5/6: side-by-side tables in a single-column layout.
  * ViT Figure 6: wrap-figure beside body text; Figure 1/Table 1: page-header rule leaking into crops.
  * Attention Table 4: whole table is one text block that used to be swallowed into the caption.
  * Mamba Table 3: a section heading below the table used to be included.
  * vLLM Figure 18: caption fused with the previous sub-caption in one PDF block.
"""
from __future__ import annotations

import itertools

import pymupdf
import pytest

from paper_reviewer.fetch import fetch_paper
from paper_reviewer.parse import extract_figures

pytestmark = pytest.mark.network




_CACHE: dict[str, dict] = {}


def run(arxiv_id: str, tmp_path_factory) -> dict:
    if arxiv_id not in _CACHE:
        try:
            p = fetch_paper(arxiv_id)
        except Exception as e:  # no network / arXiv down
            pytest.skip(f"cannot fetch {arxiv_id}: {e}")
        out = tmp_path_factory.mktemp(arxiv_id.replace(".", "_"))
        figs = extract_figures(p.pdf_path, out)
        _CACHE[arxiv_id] = {f.label: f for f in figs}
    return _CACHE[arxiv_id]


def overlaps(a, b) -> bool:
    ra, rb = pymupdf.Rect(a.bbox), pymupdf.Rect(b.bbox)
    return (ra & rb).get_area() > 0.2 * min(ra.get_area(), rb.get_area())


def no_overlaps_on_page(figs: dict):
    for a, b in itertools.combinations([f for f in figs.values() if f.image], 2):
        if a.page == b.page:
            assert not overlaps(a, b), f"{a.label} overlaps {b.label}"


def test_vllm(tmp_path_factory):
    f = run("2309.06180", tmp_path_factory)
    assert {f"Figure {i}" for i in range(1, 20)} <= set(f), "every figure incl. fused-caption Figure 18"
    assert "Table 1" in f
    no_overlaps_on_page(f)
    assert all(not x.warnings for x in f.values())
    # figure sits *above* its caption and the crop must not touch the caption
    for x in f.values():
        if x.kind == "figure":
            assert x.bbox[3] < x.caption_bbox[1], x.label


def test_resnet_stacked_tables(tmp_path_factory):
    f = run("1512.03385", tmp_path_factory)
    no_overlaps_on_page(f)
    # captions are below the tables
    for k in ("Table 3", "Table 4", "Table 5"):
        assert f[k].direction == "up", k
        assert f[k].bbox[3] < f[k].caption_bbox[1]
    assert f["Table 4"].bbox != f["Table 5"].bbox
    assert f["Table 1"].direction == "up" and f["Figure 4"].direction == "up"


def test_flashattention_side_by_side(tmp_path_factory):
    f = run("2205.14135", tmp_path_factory)
    no_overlaps_on_page(f)
    t5, t6 = f["Table 5"], f["Table 6"]
    assert t5.page == t6.page
    # one is left, the other right
    left, right = sorted([t5, t6], key=lambda t: t.bbox[0])
    assert left.bbox[2] <= right.bbox[0] + 5


def test_vit_wrapfigure_and_header_rule(tmp_path_factory):
    f = run("2010.11929", tmp_path_factory)
    no_overlaps_on_page(f)
    fig6 = f["Figure 6"]
    assert fig6.direction == "up"
    assert (fig6.bbox[2] - fig6.bbox[0]) > 80 and (fig6.bbox[3] - fig6.bbox[1]) > 80, "not just a heading"
    # the repeated page-header rule (y ~ 40pt) must not be part of any crop
    for k in ("Figure 1", "Table 1", "Figure 4", "Figure 7"):
        assert f[k].bbox[1] > 48, f"{k} starts at {f[k].bbox[1]}, header rule leaked"


def test_attention_table_is_not_swallowed_by_caption(tmp_path_factory):
    f = run("1706.03762", tmp_path_factory)
    t4 = f["Table 4"]
    assert not t4.warnings
    assert (t4.bbox[3] - t4.bbox[1]) > 100, "table body must be inside the crop"
    assert "Parser" not in t4.caption, "table cells leaked into the caption text"


def test_mamba_heading_excluded_and_failures_flagged(tmp_path_factory):
    f = run("2312.00752", tmp_path_factory)
    assert f["Table 3"].bbox[3] < 530, "section heading '4.3 DNA Modeling' leaked into Table 3"
    # Known limitation (Table 9): must be *reported*, never silently wrong
    t9 = f["Table 9"]
    assert t9.image is None and "no-content-found" in t9.warnings


def test_llama2_composite_table_is_flagged(tmp_path_factory):
    f = run("2307.09288", tmp_path_factory)
    assert f["Table 9"].image is None and "no-content-found" in f["Table 9"].warnings
    flagged = [k for k, v in f.items() if v.warnings]
    assert flagged == ["Table 9"], flagged
