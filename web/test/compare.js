// Compare the JS extractor with the Python reference (cache/<id>/figures.json).
const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
const fs = require('fs');
const path = require('path');
const PE = require('../extractor.js');

const iou = (a, b) => {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const i = ix * iy, u = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - i;
  return u ? i / u : 0;
};
(async () => {
  const ids = process.argv.slice(2);
  let bad = 0;
  for (const id of ids) {
    const dir = path.join('..', 'cache', id);
    const data = new Uint8Array(fs.readFileSync(path.join(dir, 'paper.pdf')));
    const doc = await pdfjs.getDocument({ data, verbosity: 0 }).promise;
    const t0 = Date.now();
    const out = await PE.analyze(pdfjs, doc);
    const ref = JSON.parse(fs.readFileSync(path.join(dir, 'figures.json')));
    const R = new Map(ref.map((f) => [f.label, f]));
    const J = new Map(out.figures.map((f) => [f.label, f]));
    const missing = [...R.keys()].filter((k) => !J.has(k)), extra = [...J.keys()].filter((k) => !R.has(k));
    const lows = [];
    let sum = 0, n = 0;
    for (const [k, r] of R) {
      const j = J.get(k);
      if (j && !j.bbox && r.image) { lows.push(`${k}(JS:no-content p${r.page})`); continue; }
      if (!j || !j.bbox || !r.image) continue;
      const v = iou(r.bbox, j.bbox); sum += v; n++;
      if (v < 0.9) lows.push(`${k}(${v.toFixed(2)} p${r.page}${j.page !== r.page ? ' JSpage' + j.page : ''}) PY[${r.bbox.map(Math.round)}] JS[${j.bbox.map(Math.round)}] ${r.direction}/${j.direction}`);
    }
    const warn = out.figures.filter((f) => f.warnings.length).map((f) => f.label + ':' + f.warnings.join(','));
    console.log(`\n== ${id}  ${out.figures.length} JS vs ${ref.length} PY items  (${((Date.now() - t0) / 1000).toFixed(1)}s)  meanIoU=${(sum / Math.max(1, n)).toFixed(3)}  twoCol=${out.layout.twoCol}`);
    if (missing.length) console.log('  missing in JS :', missing.join(', '));
    if (extra.length) console.log('  extra in JS   :', extra.join(', '));
    if (lows.length) console.log('  IoU<0.9       :', lows.join(' '));
    if (warn.length) console.log('  JS warnings   :', warn.join(' | '));
    bad += missing.length + extra.length + lows.length;
  }
  console.log('\nTOTAL discrepancies:', bad);
})().catch((e) => { console.error(e); process.exit(1); });
