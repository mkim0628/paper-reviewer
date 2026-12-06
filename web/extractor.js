/* Caption-anchored figure / table extraction on top of pdf.js (port of src/paper_reviewer/parse/figures.py).
 *
 * Pure geometry/heuristics: works in the browser (pdf.js from a CDN) and in Node (pdfjs-dist) so that the
 * Python implementation can be used as the reference when testing.
 *
 *   const out = await PaperExtractor.analyze(pdfjsLib, pdfDocument, { onProgress });
 *   out.figures -> [{label, kind, number, page, caption, bbox:[x0,y0,x1,y1], captionBbox, direction, warnings}]
 *   out.pages   -> [{width, height, text}]  (reading-order text per page, for the LLM)
 *
 * Coordinates are PDF points with the origin at the TOP-LEFT of the page.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PaperExtractor = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ------------------------------------------------------------------ rect helpers
  const rect = (x0, y0, x1, y1) => ({ x0, y0, x1, y1 });
  const rw = (r) => r.x1 - r.x0;
  const rh = (r) => r.y1 - r.y0;
  const area = (r) => Math.max(0, rw(r)) * Math.max(0, rh(r));
  const union = (a, b) => rect(Math.min(a.x0, b.x0), Math.min(a.y0, b.y0), Math.max(a.x1, b.x1), Math.max(a.y1, b.y1));
  const inter = (a, b) => rect(Math.max(a.x0, b.x0), Math.max(a.y0, b.y0), Math.min(a.x1, b.x1), Math.min(a.y1, b.y1));
  const interArea = (a, b) => area(inter(a, b));
  const intersects = (a, b) => interArea(a, b) > 0;
  const contains = (a, b) => a.x0 <= b.x0 && a.y0 <= b.y0 && a.x1 >= b.x1 && a.y1 >= b.y1;
  const expand = (r, d) => rect(r.x0 - d, r.y0 - d, r.x1 + d, r.y1 + d);
  const cx = (r) => (r.x0 + r.x1) / 2;

  // ------------------------------------------------------------------ constants
  const CAPTION_RE = /^\s*(Figure|Fig\.?|Table|Algorithm|Listing)\s*([A-Z]?\.?\d+(?:\.\d+)?)\s*([:.|\-–—])?/i;
  const HEADING_RE = /^\s*(?:\d+(?:\.\d+)*\.?|[A-Z]\.|Appendix\b)\s+[A-Z]/;
  const WATERMARK_RE = /^arXiv:\d{4}\.\d{4,5}/;
  const BOLD_FONT_RE = /(bold|black|heavy|semibold|demi|-Bd|BdIt|CMBX|CMB10|CMSSBX|Medi$|TB$|BX\d*$|-B$)/i;

  const normKind = (k) => {
    k = k.toLowerCase().replace(/\.$/, '');
    return k === 'fig' ? 'figure' : k === 'listing' ? 'algorithm' : k;
  };
  const isBoldName = (name) => !!name && BOLD_FONT_RE.test(String(name).replace(/^[A-Z]{6}\+/, ''));

  // ------------------------------------------------------------------ text -> segments -> blocks
  function mode(counter) {
    let best = null, bc = -1;
    for (const [k, v] of counter) if (v > bc) { best = k; bc = v; }
    return best;
  }

  function buildSegments(items) {
    // items: {x0,x1,base,size,str,bold,space}
    const sorted = items.slice().sort((a, b) => a.base - b.base || a.x0 - b.x0);
    const lines = [];
    for (const it of sorted) {
      let line = null;
      for (let k = lines.length - 1; k >= Math.max(0, lines.length - 8); k--) {
        const L = lines[k];
        if (Math.abs(L.base - it.base) <= 0.5 * Math.min(L.size, it.size)) { line = L; break; }
      }
      if (!line) { line = { base: it.base, size: it.size, items: [] }; lines.push(line); }
      line.items.push(it);
    }
    for (const L of lines) {
      L.items.sort((a, b) => a.x0 - b.x0);
      let med = null;
      L.medGap = () => { // typical (median) inter-word gap of the line
        if (med === null) {
          const gs = [];
          let pv = null;
          for (const it of L.items) { if (it.space) continue; if (pv) { const g = it.x0 - pv.x1; if (g > 0.8) gs.push(g); } pv = it; }
          gs.sort((a, b) => a - b);
          med = gs.length ? gs[Math.floor(gs.length / 2)] : 0;
        }
        return med;
      };
    }
    // A gap that lines up across several neighbouring lines is a column gutter, even when it is narrow.
    const isGutter = (L, a, b) => {
      let count = 0, blocked = 0;
      for (const O of lines) {
        if (O === L || Math.abs(O.base - L.base) > 70) continue;
        let left = false, right = false, over = false;
        for (const it of O.items) {
          if (it.space) continue;
          if (it.x1 <= a + 1) left = true;
          else if (it.x0 >= b - 1) right = true;
          else over = true;
        }
        if (over) blocked++;
        else if (left && right) count++;
      }
      return count >= 4 && count >= 2.3 * blocked;
    };
    const segs = [];
    for (const L of lines) {
      let cur = null, prev = null;
      const flush = () => { if (cur) segs.push(finishSeg(cur)); cur = null; };
      for (let idx = 0; idx < L.items.length; idx++) {
        const it = L.items[idx];
        const real = !it.space;
        if (cur && real && prev) {
          const gap = it.x0 - prev.x1;
          let split = false;
          // a caption label starting mid-line (two captions side by side with a tight gutter)
          if (gap > 1.5) {
            const m = CAPTION_RE.exec(L.items.slice(idx, idx + 5).map((x) => x.str).join(''));
            if (m && ((m[3] && ':.|'.includes(m[3])) || it.bold)) split = true;
          }
          if (!split) {
            const curText = cur.items.map((i) => i.str).join('');
            const isHeadNum = /^\s*(?:\d+(?:\.\d+)*\.?|[A-Z]\.|Appendix\s+[A-Z]?)\s*$/.test(curText);
            const lim = Math.max(it.size, prev.size);
            split = gap > 0.65 * lim && !(isHeadNum && gap <= 2.2 * lim);
            if (!split && gap >= 3.5 && isGutter(L, prev.x1, it.x0)) {
              // both sides must carry real text: a short label next to its text ("Table | 7.") is not a gutter
              const leftLen = cur.items.reduce((n, i) => n + i.str.trim().length, 0);
              const rightLen = L.items.slice(idx).reduce((n, i) => n + i.str.trim().length, 0);
              if (leftLen >= 14 && rightLen >= 14) split = true;
            }
          }
          if (split) flush();
        }
        if (!cur) {
          if (!real) continue; // never start a segment with whitespace
          cur = { items: [] };
        }
        cur.items.push(it);
        if (real) prev = it;
      }
      flush();
    }
    return segs;
  }

  function finishSeg(c) {
    const real = c.items.filter((i) => !i.space);
    const x0 = Math.min(...real.map((i) => i.x0));
    const x1 = Math.max(...real.map((i) => i.x1));
    const size = Math.max(...real.map((i) => i.size));
    const base = real.reduce((s, i) => s + i.base * i.str.length, 0) / real.reduce((s, i) => s + i.str.length, 0);
    let text = '';
    let last = null;
    for (const it of c.items) {
      if (last && !it.space && !/\s$/.test(text) && !/^\s/.test(it.str) && it.x0 - last.x1 > 0.12 * it.size) text += ' ';
      text += it.str;
      if (!it.space) last = it;
    }
    const sizes = new Map();
    let chars = 0, boldChars = 0;
    for (const it of real) {
      const n = it.str.replace(/\s/g, '').length;
      if (!n) continue;
      const k = Math.round(it.size * 2) / 2;
      sizes.set(k, (sizes.get(k) || 0) + n);
      chars += n;
      if (it.bold) boldChars += n;
    }
    return {
      x0, x1, y0: base - 0.8 * size, y1: base + 0.2 * size, base, size: mode(sizes) ?? size,
      text: text.trim(), chars, boldChars, bold: boldChars > 0.6 * Math.max(1, chars),
      firstBold: real.length ? !!real[0].bold : false,
    };
  }

  function segIsCaptionStart(s) {
    const m = CAPTION_RE.exec(s.text);
    if (!m) return false;
    const after = s.text.slice(m[0].length - (m[3] ? m[3].length : 0), m[0].length - (m[3] ? m[3].length : 0) + 1);
    const delim = !!m[3] && ':.|-–—'.includes(m[3]);
    void after;
    return !!(s.firstBold || delim);
  }

  function buildBlocks(segs, pno) {
    segs = segs.slice().sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const blocks = [];
    for (const s of segs) {
      let best = null, bestScore = Infinity;
      s.capStart = segIsCaptionStart(s);
      if (!s.capStart) {
        for (const b of blocks) {
          const last = b.segs[b.segs.length - 1];
          const gap = s.y0 - last.y1;
          if (gap < -0.3 * s.size || gap > 0.65 * s.size) continue;
          if (Math.abs(s.size - last.size) > 1.2) continue;
          const ov = Math.min(s.x1, last.x1) - Math.max(s.x0, last.x0);
          if (ov < 0.4 * Math.min(s.x1 - s.x0, last.x1 - last.x0)) continue;
          if (b.segs[0].capStart) {
            // a caption only continues with prose that is flush-left or about as wide as the caption
            const first = b.segs[0];
            const alpha = (s.text.match(/\p{L}/gu) || []).length / Math.max(1, s.text.replace(/\s/g, '').length);
            const flushLeft = Math.abs(s.x0 - first.x0) <= 4 || Math.abs(s.x0 - last.x0) <= 4;
            const wide = (s.x1 - s.x0) >= 0.6 * (last.x1 - last.x0);
            if (alpha < 0.5 || !(flushLeft || wide)) continue;
          }
          const score = gap + Math.abs(s.x0 - last.x0) * 0.05;
          if (score < bestScore) { best = b; bestScore = score; }
        }
      }
      if (best) best.segs.push(s);
      else blocks.push({ segs: [s] });
    }
    return blocks.map((b) => makeBlock(b.segs, pno)).filter(Boolean);
  }

  function makeBlock(segs, pno) {
    const sizes = new Map();
    let chars = 0, boldChars = 0, words = 0, alpha = 0, nonspace = 0;
    let bbox = null;
    const lines = [];
    for (const s of segs) {
      const r = rect(s.x0, s.y0, s.x1, s.y1);
      bbox = bbox ? union(bbox, r) : r;
      lines.push(s.text);
      words += s.text.split(/\s+/).filter(Boolean).length;
      const letters = (s.text.match(/\p{L}/gu) || []).length;
      alpha += letters;
      nonspace += s.text.replace(/\s/g, '').length;
      chars += s.chars; boldChars += s.boldChars;
      for (const [k, n] of [[Math.round(s.size * 2) / 2, s.chars]]) sizes.set(k, (sizes.get(k) || 0) + n);
    }
    const text = lines.join('\n').trim();
    if (!text) return null;
    return {
      bbox, text, nlines: segs.length, size: mode(sizes) ?? 10, bold: boldChars > 0.6 * Math.max(1, chars),
      wpl: words / segs.length, alpha: alpha / Math.max(1, nonspace), horizontal: true, page: pno, segs,
      isCaption: false, isHf: false, inGraphicBox: false, isHeading: false,
    };
  }

  function bodyLike(b) {
    return b.horizontal && !b.isHf && !b.inGraphicBox && b.nlines >= 2 && b.wpl >= 5.5 && b.alpha >= 0.72;
  }

  // ------------------------------------------------------------------ graphics from the operator list
  function mulM(m, n) { // apply m first, then n (row-vector convention, like PDF `cm`)
    return [
      m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
      m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
      m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
    ];
  }
  const applyPt = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
  function bboxOfPoints(m, pts) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const [x, y] of pts) {
      const [px, py] = applyPt(m, x, y);
      if (px < x0) x0 = px; if (px > x1) x1 = px; if (py < y0) y0 = py; if (py > y1) y1 = py;
    }
    return rect(x0, y0, x1, y1);
  }

  function graphicsFromOps(OPS, opList, viewport, pageRect) {
    const gfx = [], boxes = [];
    const pageArea = area(pageRect);
    let ctm = viewport.transform.slice();
    const stack = [];
    let curPath = null;
    const fn = opList.fnArray, args = opList.argsArray;
    const PAINT = new Set([OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke]);
    const IMG = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintSolidColorImageMask]);
    const unit = [[0, 0], [1, 0], [0, 1], [1, 1]];
    for (let i = 0; i < fn.length; i++) {
      const op = fn[i];
      if (op === OPS.save || op === OPS.beginGroup) stack.push(ctm);
      else if (op === OPS.restore || op === OPS.endGroup) { if (stack.length) ctm = stack.pop(); }
      else if (op === OPS.transform) ctm = mulM(args[i], ctm);
      else if (op === OPS.paintFormXObjectBegin) { stack.push(ctm); if (args[i][0]) ctm = mulM(args[i][0], ctm); }
      else if (op === OPS.paintFormXObjectEnd) { if (stack.length) ctm = stack.pop(); }
      else if (op === OPS.constructPath) {
        const [ops, coords] = args[i];
        const pts = [];
        let k = 0;
        for (const o of ops) {
          if (o === OPS.moveTo || o === OPS.lineTo) { pts.push([coords[k], coords[k + 1]]); k += 2; }
          else if (o === OPS.curveTo) { for (let j = 0; j < 6; j += 2) pts.push([coords[k + j], coords[k + j + 1]]); k += 6; }
          else if (o === OPS.curveTo2 || o === OPS.curveTo3) { for (let j = 0; j < 4; j += 2) pts.push([coords[k + j], coords[k + j + 1]]); k += 4; }
          else if (o === OPS.rectangle) {
            const x = coords[k], y = coords[k + 1], w = coords[k + 2], h = coords[k + 3];
            pts.push([x, y], [x + w, y + h], [x + w, y], [x, y + h]); k += 4;
          }
        }
        if (pts.length) curPath = { m: ctm, pts: (curPath ? curPath.pts : []).concat(pts) };
      } else if (PAINT.has(op)) {
        if (curPath && curPath.pts.length) {
          const r = bboxOfPoints(curPath.m, curPath.pts);
          addDrawing(r);
        }
        curPath = null;
      } else if (op === OPS.endPath || op === OPS.clip || op === OPS.eoClip) {
        if (op === OPS.endPath) curPath = null; // clip-only path: not a drawing
      } else if (IMG.has(op)) {
        const r = bboxOfPoints(ctm, unit);
        if (area(r) > 4 && area(r) < 0.95 * pageArea) gfx.push(r);
      } else if (op === OPS.paintImageXObjectRepeat) {
        const [, , , sx, sy, pos] = args[i];
        for (let k = 0; k + 1 < pos.length; k += 2) {
          const r = bboxOfPoints(ctm, [[pos[k], pos[k + 1]], [pos[k] + sx, pos[k + 1] + sy]]);
          if (area(r) > 4 && area(r) < 0.95 * pageArea) gfx.push(r);
        }
      }
    }
    function addDrawing(r) {
      if (!isFinite(r.x0) || !isFinite(r.y1)) return;
      const a = area(r);
      if (a > 0.85 * pageArea) return;
      if (rw(r) < 0.01) r.x1 = r.x0 + 0.01;
      if (rh(r) < 0.01) r.y1 = r.y0 + 0.01;
      gfx.push(r);
      if (rw(r) > 30 && rh(r) > 10 && a < 0.6 * pageArea) boxes.push(r);
    }
    return { gfx, boxes };
  }

  // ------------------------------------------------------------------ page-level parsing
  async function parsePage(pdfjs, page, pno) {
    const viewport = page.getViewport({ scale: 1 });
    const pageRect = rect(0, 0, viewport.width, viewport.height);
    const tc = await page.getTextContent();
    const opList = await page.getOperatorList(); // also loads fonts into commonObjs
    const boldCache = new Map();
    const fontBold = (fontName) => {
      if (boldCache.has(fontName)) return boldCache.get(fontName);
      let bold = false;
      try {
        if (page.commonObjs.has(fontName)) {
          const f = page.commonObjs.get(fontName);
          bold = !!f.bold || isBoldName(f.name);
        }
      } catch (e) { /* font not resolved */ }
      boldCache.set(fontName, bold);
      return bold;
    };
    const items = [], rotated = [];
    for (const it of tc.items) {
      if (it.str === undefined || it.str === '') continue;
      const M = pdfjs.Util.transform(viewport.transform, it.transform);
      const size = Math.hypot(M[2], M[3]);
      if (!isFinite(size) || size <= 0) continue;
      const horizontal = Math.abs(M[1]) < 0.2 * Math.abs(M[0]);
      const space = !it.str.trim();
      if (horizontal) {
        items.push({ x0: M[4], x1: M[4] + Math.abs(it.width), base: M[5], size, str: it.str, bold: fontBold(it.fontName), space });
      } else if (!space) {
        // rotated text (y-axis labels etc.): only its footprint matters
        const w = Math.abs(it.width);
        const ux = M[0] / size, uy = M[1] / size;
        const pts = [[M[4], M[5]], [M[4] + ux * w, M[5] + uy * w]];
        const vx = M[2] / size, vy = M[3] / size;
        pts.push([pts[0][0] + vx * size * 0.8, pts[0][1] + vy * size * 0.8], [pts[1][0] + vx * size * 0.8, pts[1][1] + vy * size * 0.8]);
        const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
        rotated.push(rect(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)));
      }
    }
    const blocks = buildBlocks(buildSegments(items), pno);
    for (const r of rotated) {
      blocks.push({
        bbox: r, text: '', nlines: 1, size: 8, bold: false, wpl: 1, alpha: 1, horizontal: false, page: pno,
        isCaption: false, isHf: false, inGraphicBox: false, isHeading: false,
      });
    }
    const g = graphicsFromOps(pdfjs.OPS, opList, viewport, pageRect);
    return { pageRect, blocks, gfx: g.gfx, boxes: g.boxes };
  }

  // ------------------------------------------------------------------ header / footer, furniture
  function detectHeaderFooter(allBlocks, pageH) {
    const n = allBlocks.length;
    if (n < 3) return;
    const keyOf = (b) => `${Math.round(b.bbox.y0 / 6)}|${b.text.trim().toLowerCase().replace(/\d+/g, '#')}`;
    const cnt = new Map();
    for (const blocks of allBlocks) {
      const seen = new Set();
      for (const b of blocks) {
        if (!b.horizontal || b.nlines > 2 || b.text.length > 120) continue;
        const k = keyOf(b);
        if (seen.has(k)) continue;
        seen.add(k);
        cnt.set(k, (cnt.get(k) || 0) + 1);
      }
    }
    const thr = Math.max(3, Math.floor(0.3 * n));
    for (const blocks of allBlocks) {
      for (const b of blocks) {
        if (!b.horizontal) continue;
        if (WATERMARK_RE.test(b.text.trim())) { b.isHf = true; continue; }
        const nearEdge = b.bbox.y1 < 0.10 * pageH || b.bbox.y0 > 0.90 * pageH;
        if (nearEdge && (cnt.get(keyOf(b)) || 0) >= thr) b.isHf = true;
        else if (nearEdge && /^\d{1,4}$/.test(b.text.trim())) b.isHf = true;
      }
    }
  }

  function furnitureKeys(pages) {
    const n = pages.length;
    if (n < 3) return new Set();
    const cnt = new Map();
    for (const p of pages) {
      const seen = new Set();
      for (const r of p.gfx) {
        if (Math.min(rw(r), rh(r)) < 3) seen.add(fkey(r));
      }
      for (const k of seen) cnt.set(k, (cnt.get(k) || 0) + 1);
    }
    const thr = Math.max(3, Math.floor(0.3 * n));
    const out = new Set();
    for (const [k, c] of cnt) if (c >= thr) out.add(k);
    return out;
  }
  const fkey = (r) => `${Math.round(r.x0 / 3)},${Math.round(r.y0 / 3)},${Math.round(r.x1 / 3)},${Math.round(r.y1 / 3)}`;

  // ------------------------------------------------------------------ captions
  function findCaptions(blocks) {
    const caps = [];
    for (const b of blocks) {
      if (b.isHf || !b.horizontal) continue;
      const m = CAPTION_RE.exec(b.text);
      if (!m) continue;
      const first = b.text.split('\n', 1)[0];
      const afterNum = first.slice(m[0].length - (m[3] ? m[3].length : 0), m[0].length - (m[3] ? m[3].length : 0) + 1);
      const hasDelim = ':.|-–—'.includes(afterNum) && afterNum !== '';
      if (!(hasDelim || b.bold)) continue;
      const rest = b.text.slice(m[0].length).trim();
      if (!rest && b.nlines === 1 && !b.bold) continue;
      caps.push({ block: b, m });
    }
    return caps;
  }

  function cleanCaption(t) {
    return t.replace(/(\w)-\n(?=[a-z])/g, '$1').replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function captionExtent(cap, blocks) {
    let r = Object.assign({}, cap.bbox);
    const texts = [cap.text];
    let cur = cap;
    const below = blocks.filter((b) => b !== cap).sort((a, b) => a.bbox.y0 - b.bbox.y0);
    for (const b of below) {
      if (b.isHf || b.isCaption || !b.horizontal) continue;
      const gap = b.bbox.y0 - cur.bbox.y1;
      if (gap < -1 || gap > 3.5) continue;
      const ov = Math.min(b.bbox.x1, cur.bbox.x1) - Math.max(b.bbox.x0, cur.bbox.x0);
      if (ov < 0.5 * Math.min(rw(b.bbox), rw(cur.bbox))) continue;
      if (Math.abs(b.size - cap.size) > 1.0 || CAPTION_RE.test(b.text)) continue;
      if (b.wpl < 3.5 || b.alpha < 0.6) continue;
      if (HEADING_RE.test(b.text) && b.nlines === 1 && b.bold) continue;
      r = union(r, b.bbox);
      texts.push(b.text);
      cur = b;
    }
    return { rect: r, text: cleanCaption(texts.join(' ')) };
  }

  // ------------------------------------------------------------------ layout
  function docLayout(allBlocks, pageW) {
    const body = [];
    for (const bl of allBlocks) for (const b of bl) if (bodyLike(b) && rw(b.bbox) > 0.15 * pageW) body.push(b);
    if (!body.length) return { textL: 0.1 * pageW, textR: 0.9 * pageW, mid: pageW / 2, twoCol: false, cols: [[0.1 * pageW, 0.9 * pageW]] };
    const textL = Math.min(...body.map((b) => b.bbox.x0));
    const textR = Math.max(...body.map((b) => b.bbox.x1));
    const tw = textR - textL, mid = (textL + textR) / 2;
    const narrow = body.filter((b) => rw(b.bbox) < 0.6 * tw);
    const twoCol = narrow.length > 0.6 * body.length;
    if (!twoCol) return { textL, textR, mid, twoCol: false, cols: [[textL, textR]] };
    const left = narrow.filter((b) => cx(b.bbox) < mid), right = narrow.filter((b) => cx(b.bbox) >= mid);
    if (!left.length || !right.length) return { textL, textR, mid, twoCol: false, cols: [[textL, textR]] };
    return {
      textL, textR, mid, twoCol: true,
      cols: [[Math.min(...left.map((b) => b.bbox.x0)), Math.max(...left.map((b) => b.bbox.x1))],
        [Math.min(...right.map((b) => b.bbox.x0)), Math.max(...right.map((b) => b.bbox.x1))]],
    };
  }

  // ------------------------------------------------------------------ region growing
  const MAX_GAP = Infinity; // pt of empty space tolerated inside one figure
  const overlapFrac = (r, x0, x1) => Math.max(0, Math.min(r.x1, x1) - Math.max(r.x0, x0)) / Math.max(1e-6, Math.min(rw(r), x1 - x0));

  function isBoundary(b, capRects) {
    if (b.isHf) return false;
    if (bodyLike(b)) return true;
    if (b.isHeading || (b.horizontal && b.nlines === 1 && b.bold && HEADING_RE.test(b.text))) return true;
    if (b.isLarge) return true;
    return capRects.some((c) => intersects(b.bbox, c));
  }

  function grow(direction, cap, xr, blocks, gfx, otherCaps, page, clipX) {
    const [x0, x1] = xr;
    let topLim = 0, botLim = rh(page);
    for (const b of blocks) {
      if (!b.isHf) continue;
      if (b.bbox.y1 <= rh(page) * 0.5) topLim = Math.max(topLim, b.bbox.y1);
      else botLim = Math.min(botLim, b.bbox.y0);
    }
    let lo, hi;
    if (direction === 'up') {
      lo = topLim; hi = cap.y0;
      for (const b of blocks) if (b.bbox.y1 <= cap.y0 + 1 && overlapFrac(b.bbox, x0, x1) >= 0.5 && isBoundary(b, otherCaps)) lo = Math.max(lo, b.bbox.y1);
      for (const c of otherCaps) if (c.y1 <= cap.y0 + 1 && Math.min(c.x1, x1) - Math.max(c.x0, x0) > 20) lo = Math.max(lo, c.y1);
    } else {
      lo = cap.y1; hi = botLim;
      for (const b of blocks) if (b.bbox.y0 >= cap.y1 - 1 && overlapFrac(b.bbox, x0, x1) >= 0.5 && isBoundary(b, otherCaps)) hi = Math.min(hi, b.bbox.y0);
      for (const c of otherCaps) if (c.y0 >= cap.y1 - 1 && Math.min(c.x1, x1) - Math.max(c.x0, x0) > 20) hi = Math.min(hi, c.y0);
    }
    if (hi - lo < 8) return null;
    const region = rect(x0 - 4, lo, x1 + 4, hi);
    // collect candidate content rects, then keep only those connected to the caption
    const parts = [];
    for (const r of gfx) {
      const px = cx(r), py = (r.y0 + r.y1) / 2;
      if (px >= region.x0 && px <= region.x1 && py >= region.y0 && py <= region.y1) {
        const c = clipX ? inter(r, region) : rect(r.x0, Math.max(r.y0, region.y0), r.x1, Math.min(r.y1, region.y1));
        if (c.x1 >= c.x0 && c.y1 >= c.y0) parts.push({ r: c, w: Math.sqrt(Math.max(area(r), 4)) });
      }
    }
    for (const b of blocks) {
      if (b.isHf || b.isCaption || bodyLike(b)) continue;
      if (contains(region, b.bbox) || interArea(b.bbox, region) > 0.8 * area(b.bbox)) {
        const c = inter(b.bbox, region);
        if (c.x1 >= c.x0 && c.y1 >= c.y0) parts.push({ r: c, w: 6 });
      }
    }
    // nearest to the caption first; stop at the first vertical gap larger than MAX_GAP
    parts.sort((a, b) => (direction === 'up' ? b.r.y1 - a.r.y1 : a.r.y0 - b.r.y0));
    let u = null, score = 0, edge = null;
    for (const p of parts) {
      if (edge !== null) {
        const gapY = direction === 'up' ? edge - p.r.y1 : p.r.y0 - edge;
        if (gapY > MAX_GAP) { // a far element only joins if it overlaps something already accepted
          if (!(u && interArea(expand(p.r, 1), u) > 0)) continue;
        }
      }
      u = u ? union(u, p.r) : p.r;
      score += p.w;
      edge = direction === 'up' ? u.y0 : u.y1;
    }
    return u ? { u, score, region } : null;
  }

  function extractPage(pno, P, caps, layout, priors, furniture) {
    const { blocks, pageRect: page } = P;
    const gfx = furniture.size ? P.gfx.filter((r) => !furniture.has(fkey(r))) : P.gfx;
    for (const b of blocks) b.inGraphicBox = P.boxes.some((r) => contains(r, expand(b.bbox, 1)) && area(r) < 0.5 * area(page));
    for (const b of blocks) b.isHeading = !!b.headCand && !gfx.some((r) => intersects(expand(b.bbox, 6), r));
    for (const b of blocks) b.isLarge = !!b.largeCand && !gfx.some((r) => intersects(expand(b.bbox, 20), r));
    for (const c of caps) c.block.isCaption = true;
    const info = caps.map((c) => { const e = captionExtent(c.block, blocks); return { cb: c.block, m: c.m, rect: e.rect, text: e.text }; });
    const entries = [];
    for (const { cb, m, rect: crect, text: ctext } of info) {
      const kind = normKind(m[1]);
      const num = m[2].replace(/^\.+|\.+$/g, '');
      const others = info.filter((o) => o.cb !== cb).map((o) => o.rect);
      const prefer = (priors && priors[kind]) || (kind === 'figure' ? 'up' : 'down');
      const tw = layout.textR - layout.textL;
      const full = [layout.textL, layout.textR];
      const leftNb = others.filter((o) => Math.abs(o.y0 - crect.y0) < 60 && o.x1 <= crect.x0 + 2 && rw(o) < 0.55 * tw);
      const rightNb = others.filter((o) => Math.abs(o.y0 - crect.y0) < 60 && o.x0 >= crect.x1 - 2 && rw(o) < 0.55 * tw);
      let cands;
      if (rw(crect) <= 0.55 * tw && (leftNb.length || rightNb.length)) {
        const lo = leftNb.length ? (Math.max(...leftNb.map((o) => o.x1)) + crect.x0) / 2 : layout.textL;
        const hi = rightNb.length ? (crect.x1 + Math.min(...rightNb.map((o) => o.x0))) / 2 : layout.textR;
        cands = [['side', [lo, hi]]];
      } else if (!layout.twoCol && rw(crect) <= 0.55 * tw) {
        cands = [['full', full], ['narrow', [crect.x0 - 6, crect.x1 + 6]]];
      } else if (!layout.twoCol || rw(crect) > 0.55 * tw) {
        cands = [['full', full]];
      } else {
        const c = cx(crect);
        cands = [['col', c < layout.mid ? layout.cols[0] : layout.cols[1]]];
        if (Math.abs(c - layout.mid) < 0.12 * tw) cands.push(['full', full]);
      }
      const cand = {};
      for (const [xname, xr] of cands) {
        for (const d of ['up', 'down']) {
          const g = grow(d, crect, xr, blocks, gfx, others, page, xname !== 'narrow');
          if (!g) continue;
          if (xname === 'full' && cands.length > 1 && layout.twoCol) {
            const gap = 0.12 * tw;
            if (!(g.u.x0 < layout.mid - gap && g.u.x1 > layout.mid + gap)) continue;
          }
          if (!cand[d] || g.score > cand[d].score) cand[d] = { score: g.score, u: g.u, xname, reg: g.region };
        }
      }
      entries.push({ cb, kind, num, crect, ctext, prefer, cand });
    }

    const padded = (c, d, crect) => {
      const pad = 3;
      let bb = inter(expand(c.u, pad), page);
      bb.y0 = Math.max(bb.y0, c.reg.y0 + 0.5);
      bb.y1 = Math.min(bb.y1, c.reg.y1 - 0.5);
      if (d === 'up') bb.y1 = Math.min(bb.y1, crect.y0 - 1);
      else bb.y0 = Math.max(bb.y0, crect.y1 + 1);
      return bb;
    };
    const options = entries.map((e) => {
      const o = [{ d: null, s: 0, r: null }];
      for (const d of Object.keys(e.cand)) o.push({ d, s: e.cand[d].score * (d === e.prefer ? 1.6 : 1), r: padded(e.cand[d], d, e.crect) });
      return o;
    });
    const conflict = (a, b) => a && b && interArea(a, b) > 0.2 * Math.min(area(a), area(b));
    const n = entries.length;
    let chosen;
    if (n > 0 && n <= 8) {
      let bestTot = -Infinity, bestCombo = null;
      const combo = new Array(n).fill(0);
      const rec = (i) => {
        if (i === n) {
          let tot = 0;
          for (let a = 0; a < n; a++) tot += options[a][combo[a]].s;
          for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) if (conflict(options[a][combo[a]].r, options[b][combo[b]].r)) tot -= 1e9;
          if (tot > bestTot) { bestTot = tot; bestCombo = combo.slice(); }
          return;
        }
        for (let k = 0; k < options[i].length; k++) { combo[i] = k; rec(i + 1); }
      };
      rec(0);
      chosen = bestCombo;
    } else {
      chosen = options.map((o) => o.reduce((bi, x, k) => (x.s > o[bi].s ? k : bi), 0));
    }
    if (P.debug) P.debug.push(...entries.map((e, i) => ({ label: e.kind + ' ' + e.num, crect: e.crect, cand: Object.fromEntries(Object.entries(e.cand).map(([d, c]) => [d, { score: Math.round(c.score), xname: c.xname, u: c.u, reg: c.reg }])), chosen: options[i][chosen[i]].d })));
    const results = [];
    entries.forEach((e, i) => {
      const opt = options[i][chosen[i]];
      const label = e.kind[0].toUpperCase() + e.kind.slice(1) + ' ' + e.num;
      const base = { label, kind: e.kind, number: e.num, page: pno + 1, caption: e.ctext, captionBbox: [e.crect.x0, e.crect.y0, e.crect.x1, e.crect.y1] };
      if (!opt.d) { results.push(Object.assign(base, { bbox: null, direction: '', warnings: ['no-content-found'], raw: {} })); return; }
      const bb = opt.r, warnings = [];
      if (area(bb) < 1500) warnings.push('tiny-region');
      if (area(bb) > 0.7 * area(page)) warnings.push('huge-region');
      const inner = blocks.filter((b) => bodyLike(b) && interArea(b.bbox, bb) > 0.5 * area(b.bbox));
      if (inner.length) warnings.push(`body-text-inside(${inner.length})`);
      const raw = {};
      for (const d of Object.keys(e.cand)) raw[d] = e.cand[d].score;
      results.push(Object.assign(base, { bbox: [bb.x0, bb.y0, bb.x1, bb.y1], direction: opt.d, warnings, raw }));
    });
    return results;
  }

  // ------------------------------------------------------------------ reading-order text (for the LLM)
  function pageText(P, layout, skip) {
    const blocks = P.blocks.filter((b) => !b.isHf && b.horizontal && b.text && !(skip || []).some((r) => !b.isCaption && interArea(b.bbox, r) > 0.6 * area(b.bbox))).sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
    const tw = layout.textR - layout.textL;
    const out = [];
    let L = [], R = [];
    const flush = () => {
      const byY = (a, b) => a.bbox.y0 - b.bbox.y0;
      out.push(...L.sort(byY), ...R.sort(byY));
      L = []; R = [];
    };
    for (const b of blocks) {
      const wide = !layout.twoCol || rw(b.bbox) > 0.55 * tw;
      if (wide) { flush(); out.push(b); }
      else if (cx(b.bbox) < layout.mid) L.push(b); else R.push(b);
    }
    flush();
    return out.map((b) => b.text.replace(/(\w)-\n(?=[a-z])/g, '$1').replace(/\n/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n\n');
  }

  // ------------------------------------------------------------------ public API
  async function analyze(pdfjs, doc, opts = {}) {
    const progress = opts.onProgress || (() => {});
    const N = doc.numPages;
    const pages = [];
    for (let i = 0; i < N; i++) {
      const page = await doc.getPage(i + 1);
      pages.push(await parsePage(pdfjs, page, i));
      page.cleanup();
      progress({ stage: 'parse', done: i + 1, total: N });
    }
    const pageH = pages[0].pageRect.y1, pageW = pages[0].pageRect.x1;
    const allBlocks = pages.map((p) => p.blocks);
    detectHeaderFooter(allBlocks, pageH);
    const layout = docLayout(allBlocks, pageW);
    const sizes = new Map();
    for (const bl of allBlocks) for (const b of bl) if (bodyLike(b)) sizes.set(b.size, (sizes.get(b.size) || 0) + b.text.length);
    const bodySize = mode(sizes) ?? 10;
    for (const bl of allBlocks) {
      for (const b of bl) {
        const flat = b.text.split(/\s+/).filter(Boolean).join(' ');
        b.largeCand = !!(b.horizontal && !b.isHf && !b.inGraphicBox && b.nlines <= 6 && b.size >= bodySize + 1.5 && b.alpha >= 0.7 && b.text.length > 3);
        b.headCand = !!(b.horizontal && !b.isHf && flat.split(' ').length <= 12 && /^(?:\d+(?:\.\d+)*\.?|[A-Z]\.)\s+[A-Z]/.test(flat) &&
          ((b.nlines === 1 && b.size >= bodySize - 0.01) || (b.nlines <= 2 && ((b.bold && b.size >= bodySize - 0.5) || b.size >= bodySize + 0.5))));
      }
    }
    const furniture = furnitureKeys(pages);

    const run = (priors) => {
      const found = new Map();
      pages.forEach((P, pno) => {
        const caps = findCaptions(P.blocks);
        for (const f of extractPage(pno, P, caps, layout, priors, furniture)) {
          const key = f.kind + '|' + f.number;
          const strength = (x) => Math.max(0, ...Object.values(x.raw || {}));
          if (found.has(key) && strength(f) <= strength(found.get(key))) continue;
          found.set(key, f);
        }
      });
      return found;
    };
    progress({ stage: 'layout', done: 0, total: 1 });
    let found = run(null);
    const votes = {};
    for (const f of found.values()) {
      if (!f.direction) continue;
      const o = f.direction === 'up' ? 'down' : 'up';
      if ((f.raw[f.direction] || 0) > 2.5 * (f.raw[o] || 0)) {
        votes[f.kind] = votes[f.kind] || { up: 0, down: 0 };
        votes[f.kind][f.direction]++;
      }
    }
    const priors = {};
    for (const [k, v] of Object.entries(votes)) if (v.up + v.down >= 2) priors[k] = v.up >= v.down ? 'up' : 'down';
    if (Object.keys(priors).length) found = run(priors);

    const figures = [...found.values()].sort((a, b) => a.page - b.page || ((a.bbox ? a.bbox[1] : 0) - (b.bbox ? b.bbox[1] : 0)));
    // overlapping crops => one grabbed the other's content
    const byPage = new Map();
    for (const f of figures) if (f.bbox) { if (!byPage.has(f.page)) byPage.set(f.page, []); byPage.get(f.page).push(f); }
    for (const fs of byPage.values()) {
      for (let i = 0; i < fs.length; i++) for (let j = i + 1; j < fs.length; j++) {
        const a = rect(...fs[i].bbox), b = rect(...fs[j].bbox);
        if (interArea(a, b) > 0.2 * Math.min(area(a), area(b))) { fs[i].warnings.push('overlaps:' + fs[j].label); fs[j].warnings.push('overlaps:' + fs[i].label); }
      }
    }
    for (const kind of ['figure', 'table']) {
      const nums = figures.filter((f) => f.kind === kind && /^\d+$/.test(f.number)).map((f) => +f.number).sort((a, b) => a - b);
      if (nums.length) {
        const last = nums[nums.length - 1];
        for (let k = 1; k <= last; k++) if (!nums.includes(k)) {
          const f = figures.find((x) => x.kind === kind && +x.number === last);
          if (f) f.warnings.push(`numbering-gap:${kind} ${k} not found`);
        }
      }
    }
    const texts = pages.map((P, i) => ({
      width: P.pageRect.x1, height: P.pageRect.y1,
      // text inside an extracted figure/table region is artwork, not prose: keep it out of the LLM input
      text: pageText(P, layout, figures.filter((f) => f.page === i + 1 && f.bbox && f.kind !== 'table').map((f) => rect(...f.bbox))),
    }));
    return { figures, pages: texts, layout, bodySize, _pages: pages };
  }

  return { analyze, _internal: { extractPage, findCaptions, captionExtent, bodyLike, docLayout } };
});
