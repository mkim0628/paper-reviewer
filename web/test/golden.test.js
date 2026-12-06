// Regression tests for the JS extractor on real papers (PDFs come from ../cache, filled by `paper-reviewer fetch`).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
const PE = require('../extractor.js');

const cache = new Map();
async function run(id) {
  if (!cache.has(id)) {
    const file = `../cache/${id}/paper.pdf`;
    if (!fs.existsSync(file)) return null;
    const doc = await pdfjs.getDocument({ data: new Uint8Array(fs.readFileSync(file)), verbosity: 0 }).promise;
    const out = await PE.analyze(pdfjs, doc);
    cache.set(id, Object.assign(out, { by: new Map(out.figures.map((f) => [f.label, f])) }));
  }
  return cache.get(id);
}
const inter = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) * Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
const areaOf = (a) => (a[2] - a[0]) * (a[3] - a[1]);
function noOverlaps(out) {
  const fs_ = out.figures.filter((f) => f.bbox);
  for (let i = 0; i < fs_.length; i++) for (let j = i + 1; j < fs_.length; j++) {
    if (fs_[i].page !== fs_[j].page) continue;
    assert.ok(inter(fs_[i].bbox, fs_[j].bbox) <= 0.2 * Math.min(areaOf(fs_[i].bbox), areaOf(fs_[j].bbox)), `${fs_[i].label} overlaps ${fs_[j].label}`);
  }
}
const need = async (t, id) => { const o = await run(id); if (!o) { t.skip(`no cached PDF for ${id}`); return null; } return o; };

test('vLLM: all 19 figures + Table 1, figures above their captions, no warnings', async (t) => {
  const o = await need(t, '2309.06180'); if (!o) return;
  for (let i = 1; i <= 19; i++) assert.ok(o.by.has(`Figure ${i}`), `Figure ${i} (18 = fused caption)`);
  assert.ok(o.by.has('Table 1'));
  noOverlaps(o);
  for (const f of o.figures) { assert.deepStrictEqual(f.warnings, [], f.label); if (f.kind === 'figure') assert.ok(f.bbox[3] < f.captionBbox[1], f.label); }
});

test('ResNet: stacked tables with captions below are distinct', async (t) => {
  const o = await need(t, '1512.03385'); if (!o) return;
  noOverlaps(o);
  for (const k of ['Table 3', 'Table 4', 'Table 5', 'Table 7', 'Table 8']) { assert.strictEqual(o.by.get(k).direction, 'up', k); assert.ok(o.by.get(k).bbox, k); }
  assert.notDeepStrictEqual(o.by.get('Table 4').bbox, o.by.get('Table 5').bbox);
  assert.ok(o.figures.every((f) => !f.warnings.length));
});

test('FlashAttention: side-by-side tables (single column) and header rule', async (t) => {
  const o = await need(t, '2205.14135'); if (!o) return;
  noOverlaps(o);
  const [l, r] = [o.by.get('Table 5'), o.by.get('Table 6')].sort((a, b) => a.bbox[0] - b.bbox[0]);
  assert.ok(l.bbox[2] <= r.bbox[0] + 5);
  assert.ok(o.by.get('Figure 1').bbox[1] < 100, 'figure 1 must not be cut by the small bold "5 Mask" label');
});

test('ViT: wrap-figure beside text, page-header rule excluded', async (t) => {
  const o = await need(t, '2010.11929'); if (!o) return;
  noOverlaps(o);
  const f6 = o.by.get('Figure 6');
  assert.ok(f6.bbox[2] - f6.bbox[0] > 80 && f6.bbox[3] - f6.bbox[1] > 80);
  for (const k of ['Figure 1', 'Table 1', 'Figure 4', 'Figure 7']) assert.ok(o.by.get(k).bbox[1] > 48, `${k} starts at ${o.by.get(k).bbox[1]}`);
});

test('Attention: table block is not swallowed by its caption', async (t) => {
  const o = await need(t, '1706.03762'); if (!o) return;
  const t4 = o.by.get('Table 4');
  assert.ok(t4.bbox[3] - t4.bbox[1] > 100);
  assert.ok(!/Parser/.test(t4.caption));
});

test('Mamba: tight gutter splits two side-by-side captions; heading excluded; failure is reported', async (t) => {
  const o = await need(t, '2312.00752'); if (!o) return;
  noOverlaps(o);
  const t4 = o.by.get('Table 4'), t5 = o.by.get('Table 5');
  assert.ok(t4.bbox && t5.bbox && t4.bbox[2] < t5.bbox[0] + 20, 'tables are left/right');
  assert.ok(o.by.get('Table 3').bbox[3] < 530, 'heading 4.3 not included');
  assert.ok(o.by.get('Table 9').warnings.includes('no-content-found'));
});

test('Llama 2: tables are tight (better than the PDF-block based reference); composite table flagged', async (t) => {
  const o = await need(t, '2307.09288'); if (!o) return;
  assert.ok(o.by.get('Table 42').bbox[3] - o.by.get('Table 42').bbox[1] > 40, 'Table 42 must not be a sliver');
  assert.ok(o.by.get('Table 4').bbox[1] > 455, 'body sentence above Table 4 not included');
  assert.deepStrictEqual(o.figures.filter((f) => f.warnings.length).map((f) => f.label), ['Table 9']);
});

test('reading-order text exists for every page', async (t) => {
  const o = await need(t, '2309.06180'); if (!o) return;
  assert.strictEqual(o.pages.length, 16);
  assert.ok(o.pages[0].text.includes('PagedAttention'));
});
